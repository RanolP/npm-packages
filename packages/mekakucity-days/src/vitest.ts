import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { DaysRuntime, inDaysIsolate, type DaysContextOptions } from "./runtime.js";

export interface UseDaysOptions {
  /** Modules that define the actor classes, relative to the working directory. */
  readonly entry: string | readonly string[];
  /** The days host binary; defaults to the one built for this package. */
  readonly binary?: string;
  /**
   * Gives actors `this.ctx`: `provider` is the ActorContextProvider the test imports, and `export` of `module`
   * (relative to the working directory) is the same provider for the actor isolates.
   */
  readonly context?: DaysContextOptions;
}

/** vitest's module runner in a test file's worker, which loads modules as the test file's imports do. */
const moduleRunner = (): { import(url: string): Promise<unknown> } => {
  const runner = (globalThis as { __vitest_mocker__?: { moduleRunner?: { import?: unknown } } }).__vitest_mocker__?.moduleRunner;
  if (typeof runner?.import !== "function") throw new Error("useDays found no vitest module runner in this days isolate");
  return runner as { import(url: string): Promise<unknown> };
};

/**
 * Starts a days host for this test file. Writes from `beforeAll` form the file's base state; every test runs on
 * a copy of it that is dropped afterwards, whether the test passed or not. Its replay check is on: a test fails
 * when a delivery or timer run it caused would replay differently after a restart.
 *
 * In a test file that the days vitest pool runs, the actors run in the test file's own isolate instead, with the
 * `entry` modules loaded as the test file's imports are, so `vi.mock`, fake timers and stubbed globals reach
 * them. Each actor keeps its own runtime, and every value between actors goes through the codec as between
 * isolates; module-level variables are shared, so there is no replay check.
 */
export const useDays = (options: UseDaysOptions): (() => DaysRuntime) => {
  let runtime: DaysRuntime | undefined;
  const entries = (typeof options.entry === "string" ? [options.entry] : options.entry).map((path) => resolve(path));
  beforeAll(async () => {
    if (inDaysIsolate()) {
      const runner = moduleRunner();
      for (const entry of entries) await runner.import(entry);
      runtime = DaysRuntime.here(options.context?.provider);
      return;
    }
    runtime = await DaysRuntime.start({
      entries,
      replayCheck: true,
      ...(options.binary ? { binary: options.binary } : {}),
      ...(options.context ? { context: { ...options.context, module: resolve(options.context.module) } } : {}),
    });
  });
  beforeEach(() => runtime?.fork());
  afterEach(() => runtime?.drop());
  afterAll(() => runtime?.[Symbol.asyncDispose]());
  return () => {
    if (!runtime) throw new Error("The days runtime is available in hooks and tests, after useDays starts it");
    return runtime;
  };
};
