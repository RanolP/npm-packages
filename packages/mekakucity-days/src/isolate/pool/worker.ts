// The entry of the vitest pool worker, an app of `days --apps`. Its one request is the pool's channel: the
// request body carries the pool's lines and the response body the worker's (see ../../pool-protocol.ts).
// vitest loads on that request, after the lines below give `process` what its worker reads while it loads.
import { EventEmitter } from "node:events";
import { decode, encode } from "../../codec.js";
import type { PoolLine, Project } from "../../pool-protocol.js";
import { answered, ask, connect } from "./channel.js";
import { importExternal, provide } from "./externals.js";
import { listProject } from "./mock-fs.js";

/** The file of the `vitest` package's main module, which the pool bundles with the worker. */
declare const __DAYS_POOL_VITEST__: string;

const processEvents = new EventEmitter();
const node = process as unknown as Record<string, unknown>;
for (const key of ["on", "off", "once", "emit", "listeners", "removeListener", "removeAllListeners", "addListener", "prependListener"]) {
  const method = (processEvents as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>)[key];
  node[key] ??= method ? method.bind(processEvents) : () => process;
}
node.memoryUsage ??= () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 });
node.execArgv ??= [];
node.hrtime ??= Object.assign(
  (previous?: [number, number]) => {
    const now = performance.now() * 1e6 - (previous ? previous[0] * 1e9 + previous[1] : 0);
    return [Math.floor(now / 1e9), Math.floor(now % 1e9)];
  },
  { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) },
);
node.exit ??= (code?: number) => {
  throw new Error(`process.exit(${code ?? ""}) is not available in days isolates`);
};

/** Calls `onLine` with each line of `body`. */
const readLines = async (body: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> => {
  const reader = body.getReader();
  const text = new TextDecoder();
  let buffered = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    buffered += text.decode(chunk.value, { stream: true });
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      onLine(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
    }
  }
};

let serving = false;

export default {
  async fetch(request: Request): Promise<Response> {
    if (serving || !request.body) return new Response("This days pool worker already has its pool", { status: 409 });
    serving = true;
    const [{ init, runBaseTests, setupEnvironment }, vitest] = await Promise.all([import("vitest/worker"), import("vitest")]);
    let out!: ReadableStreamDefaultController<Uint8Array>;
    const response = new ReadableStream<Uint8Array>({ start: (controller) => void (out = controller) });
    const bytes = new TextEncoder();
    const send = (line: string) => out.enqueue(bytes.encode(`${line}\n`));
    const listeners = new Set<(message: unknown) => void>();
    // vitest's messages wait here until its worker listens.
    let early: unknown[] | undefined = [];
    void readLines(request.body, (text) => {
      const line = JSON.parse(text) as PoolLine;
      if ("v" in line) {
        const message = decode(line.v);
        if (early) early.push(message);
        else for (const listener of listeners) listener(message);
      } else if ("a" in line) answered(line);
    }).then(
      () => out.close(),
      (error: unknown) => out.error(error),
    );
    connect(send);
    // The answer comes in on the channel, so the worker starts once the response below is on its way.
    void ask({ t: "project" }).then((answer) => {
      const project = answer as Project;
      node.cwd = () => project.cwd;
      listProject(project);
      start();
      const waiting = early ?? [];
      early = undefined;
      for (const message of waiting) for (const listener of listeners) listener(message);
    });
    return new Response(response, { headers: { "content-type": "application/x-ndjson" } });

    function start(): void {
      init({
      post: (message) => send(JSON.stringify({ v: encode(message) } satisfies PoolLine)),
      on: (listener) => void listeners.add(listener),
      off: (listener) => void listeners.delete(listener),
      runTests: (state, traces) => runBaseTests("run", state, traces),
      collectTests: (state, traces) => runBaseTests("collect", state, traces),
      setup: setupEnvironment,
      onModuleRunner: (runner) => {
        // Test files and packages import `vitest` as an external module; it must be the instance this worker runs.
        provide(__DAYS_POOL_VITEST__, vitest as unknown as Record<string, unknown>);
        const evaluator = runner.evaluator as unknown as { runExternalModule(id: string): Promise<unknown> };
        evaluator.runExternalModule = importExternal;
      },
      });
    }
  },
};
