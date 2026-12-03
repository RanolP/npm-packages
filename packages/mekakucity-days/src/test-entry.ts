import { init, runBaseTests, setupEnvironment } from "vitest/worker";
import { TestRunner } from "vitest";
import { createRootActorRuntime } from "./index.js";

// Runs inside the katsudou host as the long-lived test worker; the host speaks length-prefixed frames over stdio.
type TestOps = {
  op_k_test_frame_write(bytes: Uint8Array): void;
  op_k_test_frame_read(): Promise<Uint8Array | null>;
  op_k_test_root_begin(appId: string): void | Promise<void>;
  op_k_test_root_end(ok: boolean): void | Promise<void>;
  op_k_storage_fork(): Promise<void>;
  op_k_storage_drop(): Promise<void>;
};
const core = (globalThis as unknown as { Deno: { core: { ops: TestOps; serialize(v: unknown): Uint8Array; deserialize(b: Uint8Array): unknown }; args?: string[] } }).Deno.core;
const ops = core.ops;

const listeners = new Set<(message: unknown) => void>();
let stopped = false;

const pump = async (): Promise<void> => {
  while (!stopped) {
    const frame = await ops.op_k_test_frame_read();
    // First byte is 1 when a payload follows and 0 at end of input.
    if (frame === null || frame[0] !== 1) return;
    const message = core.deserialize(frame.subarray(1)) as { __katsudouApp?: string };
    if (message && typeof message === "object" && "__katsudouApp" in message) {
      app = message.__katsudouApp;
      continue;
    }
    for (const listener of [...listeners]) listener(message);
  }
};

// The app tests run against, delivered by the pool as the first frame.
let app: string | undefined;
const appId = (): string => {
  if (!app) throw new Error("katsudou test entry did not receive an app id");
  return app;
};

// One root per stretch of work: a file-level root carries top level and beforeAll, each test gets a fork of
// base storage that beforeEach, the test and afterEach all run on, and afterAll returns to a file-level root on base.
let rootOpen = false;
const beginRoot = async (): Promise<void> => {
  if (rootOpen) return;
  await ops.op_k_test_root_begin(appId());
  rootOpen = true;
};
const endRoot = async (ok: boolean): Promise<void> => {
  if (!rootOpen) return;
  rootOpen = false;
  await ops.op_k_test_root_end(ok);
};

// Hooks go on the stock runner's prototype so the user's config need not name a runner.
const proto = TestRunner.prototype as unknown as Record<string, (...args: any[]) => any>;
const wrap = (name: string, before: ((...args: any[]) => Promise<void>) | undefined, after: (() => Promise<void>) | undefined): void => {
  const original = proto[name];
  proto[name] = async function (this: unknown, ...args: unknown[]) {
    await before?.(...args);
    try {
      return await original?.apply(this, args);
    } finally {
      await after?.();
    }
  };
};

let forked = false;
wrap("importFile", beginRoot, undefined);
wrap("onBeforeRunSuite", beginRoot, undefined);
wrap("onBeforeTryTask", async (task: { concurrent?: boolean }) => {
  // Hooks of concurrent tests would interleave over one host root and one fork stack.
  if (task.concurrent) throw new Error("katsudou pool: concurrent tests are not supported (storage forks are per process)");
  await endRoot(true);
  await beginRoot();
  await ops.op_k_storage_fork();
  forked = true;
}, undefined);
// onAfterRetryTask runs after afterEach on every try, pass or fail; onAfterTryTask is skipped when the test throws.
// Storage ops need an open root that has not staged work yet, so the drop runs in a fresh one.
wrap("onAfterRetryTask", undefined, async () => {
  await endRoot(true);
  await beginRoot();
  if (forked) {
    forked = false;
    await ops.op_k_storage_drop();
  }
});
const originalAfterSuite = proto.onAfterRunSuite;
proto.onAfterRunSuite = async function (this: unknown, suite: { filepath?: string }) {
  try {
    return await originalAfterSuite?.call(this, suite);
  } finally {
    if (suite.filepath) await endRoot(true);
  }
};

// One runtime serves every test: the host swaps which root its ops belong to, and ActorRuntime.current
// finds this runtime through the context that root.run sets up around vitest's worker. The runtime needs an
// open root to learn its identity, so the app id frame is read and a root begun before it is created.
// The host forbids Deno.env.set, which vitest's worker init uses for its pool ids, so env becomes a plain object.
const proc = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process;
Object.defineProperty(proc, "env", { value: {}, writable: true, configurable: true, enumerable: true });

const first = await ops.op_k_test_frame_read();
if (first !== null && first[0] === 1) {
  const hello = core.deserialize(first.subarray(1)) as { __katsudouApp?: string };
  app = hello.__katsudouApp;
}
await beginRoot();
const root = createRootActorRuntime();
await root.run(async () => {
  init({
    post: (message) => ops.op_k_test_frame_write(core.serialize(message)),
    on: (callback) => {
      listeners.add(callback);
    },
    off: (callback) => {
      listeners.delete(callback);
    },
    teardown: () => {
      stopped = true;
      listeners.clear();
    },
    runTests: (state, traces) => runBaseTests("run", state, traces),
    collectTests: (state, traces) => runBaseTests("collect", state, traces),
    setup: setupEnvironment,
  });

  await pump();
});
