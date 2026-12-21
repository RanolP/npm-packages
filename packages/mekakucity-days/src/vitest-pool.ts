import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { request, type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PoolOptions, PoolRunnerInitializer, PoolWorker, WorkerRequest } from "vitest/node";
import { daysBinary } from "./binary.js";
import { decode, encode } from "./codec.js";
import { bundleExternal, poolWorkerApp } from "./pool-bundle.js";
import type { AnswerLine, PoolAsk, PoolLine, Project } from "./pool-protocol.js";

export interface DaysPoolOptions {
  /** The days host binary; defaults to the one built for this package. */
  readonly binary?: string;
}

/**
 * A vitest pool that runs each test file in a days app isolate, where the code under test runs in production:
 * with the isolate's web APIs and Node built-ins, and no others. vitest's own APIs work as in Node, such as
 * `vi.mock`, `vi.fn`, fake timers and snapshots. Set it as `test.pool` in the vitest config.
 */
export const daysPool = (options: DaysPoolOptions = {}): PoolRunnerInitializer => ({
  name: "days",
  createPoolWorker: (pool) => new DaysPoolWorker(pool, options.binary ?? daysBinary()),
});

/** A loopback port no one listens on now. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

const call = (options: RequestOptions, body: string) =>
  new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sent = request(options, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (text += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, text }));
      response.on("error", reject);
    });
    sent.on("error", reject);
    sent.end(body);
  });

/** The files and directories under `root`, outside node_modules and dot directories. */
const listProject = async (root: string): Promise<Project> => {
  const files: string[] = [];
  const directories: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    directories.push(directory);
    const entries = await readdir(directory, { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) return;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(path);
    }));
  };
  await walk(root);
  return { cwd: process.cwd(), files, directories };
};

/** The conditions that `--conditions` / `-C` in `execArgv` add, as Node reads them. */
const nodeConditions = (execArgv: readonly string[]): string[] => {
  const conditions: string[] = [];
  for (let index = 0; index < execArgv.length; index++) {
    const argument = execArgv[index]!;
    const inline = /^(?:--conditions|-C)=(.*)$/.exec(argument);
    if (inline) conditions.push(inline[1]!);
    else if ((argument === "--conditions" || argument === "-C") && index + 1 < execArgv.length) conditions.push(execArgv[++index]!);
  }
  return conditions;
};

/**
 * Answers what the worker asks the pool (see {@link PoolAsk}) for the project at `root`, whose test files run
 * with `conditions`.
 */
const answer = async (ask: PoolAsk, root: string, conditions: readonly string[]): Promise<unknown> => {
  switch (ask.t) {
    case "project":
      return listProject(root);
    case "external":
      return bundleExternal(ask.id, conditions);
    case "readFile":
      return readFile(ask.path, "utf8");
    case "writeFile":
      await writeFile(ask.path, ask.text);
      return null;
    case "mkdir":
      await mkdir(ask.path, { recursive: true });
      return null;
    case "unlink":
      await unlink(ask.path);
      return null;
  }
};

/** How long a host may take to open its admin socket before the worker gives up. */
const START_TIMEOUT_MS = 30_000;
/** How long a host may take to exit on SIGTERM before it is killed. */
const STOP_TIMEOUT_MS = 10_000;

/**
 * One days host process serving one pool worker app. Its channel is one HTTP request to the app: lines from the
 * pool go in the request body and lines from the worker come back in the response body.
 */
class DaysPoolWorker implements PoolWorker {
  readonly name = "days";
  readonly #pool: PoolOptions;
  readonly #binary: string;
  readonly #events = new EventEmitter();
  #directory: string | undefined;
  #host: ChildProcess | undefined;
  #channel: ClientRequest | undefined;
  #stopping = false;

  constructor(pool: PoolOptions, binary: string) {
    this.#pool = pool;
    this.#binary = binary;
  }

  on(event: string, callback: (arg: unknown) => void): void {
    this.#events.on(event, callback);
  }

  off(event: string, callback: (arg: unknown) => void): void {
    this.#events.off(event, callback);
  }

  send(message: WorkerRequest): void {
    this.#write({ v: encode(message) });
  }

  deserialize(data: unknown): unknown {
    return data;
  }

  async start(): Promise<void> {
    const app = await poolWorkerApp(this.#pool.distPath);
    const directory = (this.#directory = await mkdtemp(join(tmpdir(), "days-pool-")));
    const port = await freePort();
    const admin = join(directory, "admin.sock");
    await writeFile(join(directory, "days.json"), JSON.stringify({ listen: `127.0.0.1:${port}`, admin }));
    const host = (this.#host = spawn(this.#binary, ["--apps", join(directory, "days.json")], { stdio: ["ignore", "pipe", "pipe"] }));
    // Every worker pipes into vitest's two streams, as its forks do.
    const { outputStream, errorStream } = this.#pool.project.vitest.logger;
    for (const stream of [outputStream, errorStream]) stream.setMaxListeners(stream.getMaxListeners() + 1);
    host.stdout!.pipe(outputStream, { end: false });
    host.stderr!.pipe(errorStream, { end: false });
    host.once("close", () => {
      for (const stream of [outputStream, errorStream]) stream.setMaxListeners(stream.getMaxListeners() - 1);
    });
    host.once("exit", (code, signal) => this.#events.emit("exit", code ?? signal));
    for (const started = Date.now(); !existsSync(admin); await new Promise((resolve) => setTimeout(resolve, 20))) {
      if (host.exitCode !== null || host.signalCode !== null) throw new Error(`The days host exited before it started (${host.exitCode ?? host.signalCode})`);
      if (Date.now() - started > START_TIMEOUT_MS) throw new Error(`The days host did not start in ${START_TIMEOUT_MS / 1000}s`);
    }
    const deployed = await call(
      { socketPath: admin, method: "PUT", path: "/apps/vitest" },
      // `process.env` is what vitest gives its workers. A test file may hold the isolate as long as vitest lets it,
      // and use as much memory as Node would give it.
      JSON.stringify({ dir: app, env: this.#environment(), limits: { heapMb: null, blockMs: null, actionMs: null } }),
    );
    if (deployed.status !== 200) throw new Error(`The days host did not deploy the pool worker: ${deployed.text}`);
    await new Promise<void>((resolve, reject) => {
      const channel = (this.#channel = request(
        { host: "127.0.0.1", port, method: "POST", path: "/apps/vitest/", headers: { "transfer-encoding": "chunked" } },
        (response) => {
          if (response.statusCode !== 200) {
            reject(new Error(`The pool worker refused its channel with status ${response.statusCode}`));
            return;
          }
          response.on("error", (error) => this.#fail(error));
          this.#read(response);
          resolve();
        },
      ));
      channel.on("error", (error) => {
        this.#fail(error);
        reject(error);
      });
      channel.flushHeaders();
    });
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#channel?.end();
    this.#channel = undefined;
    const host = this.#host;
    this.#host = undefined;
    if (host && host.exitCode === null && host.signalCode === null) {
      const exited = new Promise((resolve) => host.once("exit", resolve));
      const kill = setTimeout(() => host.kill("SIGKILL"), STOP_TIMEOUT_MS);
      host.kill("SIGTERM");
      await exited;
      clearTimeout(kill);
    }
    if (this.#directory) await rm(this.#directory, { recursive: true, force: true });
    this.#directory = undefined;
  }

  #environment(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.#pool.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  }

  /** Reports a broken channel, unless `stop()` broke it by stopping the host. */
  #fail(error: Error): void {
    if (!this.#stopping) this.#events.emit("error", error);
  }

  #write(line: PoolLine): void {
    this.#channel?.write(`${JSON.stringify(line)}\n`);
  }

  #read(response: IncomingMessage): void {
    let buffered = "";
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => {
      buffered += chunk;
      for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
        const line = JSON.parse(buffered.slice(0, newline)) as PoolLine;
        buffered = buffered.slice(newline + 1);
        if ("v" in line) this.#events.emit("message", decode(line.v));
        else if ("q" in line) void this.#answer(line.q, line.ask);
      }
    });
  }

  async #answer(q: number, ask: PoolAsk): Promise<void> {
    let line: AnswerLine;
    try {
      const value = await answer(ask, this.#pool.project.config.root, nodeConditions(this.#pool.execArgv));
      line = { a: q, ok: true, value: encode(value) };
    } catch (error) {
      const { message, code } = error as { message?: string; code?: string };
      line = { a: q, ok: false, error: { message: message ?? String(error), ...(code ? { code } : {}) } };
    }
    this.#write(line);
  }
}
