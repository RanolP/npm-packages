import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deserialize, serialize } from "node:v8";
import type { PoolOptions, PoolWorker, WorkerRequest } from "vitest/node";

export interface KatsudouPoolOptions {
  /** App id to actor bundle path (relative to the vitest process cwd). The first entry is the app tests run against. */
  apps: Record<string, string>;
  /** Path to the katsudou binary. Until prebuilt binaries ship, the default is the package's own target/debug build, then target/release. */
  binary?: string;
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const testEntry = fileURLToPath(new URL("./test-entry.js", import.meta.url));
const SIGKILL_TIMEOUT = 500;

const defaultBinary = (): string => {
  for (const profile of ["debug", "release"]) {
    const candidate = resolve(packageRoot, "target", profile, "katsudou");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("katsudou binary not found under target/debug or target/release; pass { binary } to katsudouPool");
};

class KatsudouPoolWorker implements PoolWorker {
  name = "katsudou";
  private readonly emitter = new EventEmitter();
  private child: ChildProcess | undefined;
  private stopping = false;
  private buffered = Buffer.alloc(0);

  constructor(
    private readonly options: PoolOptions,
    private readonly config: KatsudouPoolOptions,
  ) {}

  on(event: string, callback: (...args: any[]) => void): void {
    this.emitter.on(event, callback);
  }

  off(event: string, callback: (...args: any[]) => void): void {
    this.emitter.off(event, callback);
  }

  send(message: WorkerRequest): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) throw new Error("katsudou host is not running");
    const payload = serialize(message);
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length);
    stdin.write(Buffer.concat([header, payload]));
  }

  async start(): Promise<void> {
    if (this.child) return;
    const apps = Object.entries(this.config.apps).flatMap(([id, bundle]) => ["--app", `${id}=${resolve(bundle)}`]);
    const child = spawn(this.config.binary ?? defaultBinary(), [...apps, "--test-stdio", "--entry", testEntry], {
      env: this.options.env as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    // The host gives the entry no environment, so the app id travels as the first frame.
    this.send({ __katsudouApp: Object.keys(this.config.apps)[0] } as unknown as Parameters<typeof this.send>[0]);
    child.stdout!.on("data", (chunk: Buffer) => this.onData(chunk));
    child.stderr!.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    child.stdin!.on("error", () => {});
    child.on("error", (error) => this.emitter.emit("error", error));
    child.on("exit", (code, signal) => {
      if (this.stopping) return;
      // A host that dies on its own must fail the run: vitest's rpc has no timeout and would wait forever.
      this.emitter.emit("error", new Error(`katsudou host exited unexpectedly (code ${code}, signal ${signal})`));
      this.emitter.emit("exit", code, signal);
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    const exited = new Promise<void>((done) => {
      if (child.exitCode != null || child.signalCode != null) done();
      else child.once("exit", () => done());
    });
    // Closing stdin lets the host clean its temp dir; signals only follow when it lingers.
    const termTimer = setTimeout(() => child.kill("SIGTERM"), SIGKILL_TIMEOUT);
    const killTimer = setTimeout(() => child.kill("SIGKILL"), SIGKILL_TIMEOUT * 4);
    child.stdin?.end();
    await exited;
    clearTimeout(termTimer);
    clearTimeout(killTimer);
    this.child = undefined;
  }

  deserialize(data: unknown): unknown {
    return data;
  }

  private onData(chunk: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    while (this.buffered.length >= 4) {
      const length = this.buffered.readUInt32LE(0);
      if (this.buffered.length < 4 + length) return;
      const payload = this.buffered.subarray(4, 4 + length);
      this.buffered = this.buffered.subarray(4 + length);
      // The host's V8 writes serializer version 16 and node's V8 reads up to 15, so the header byte is lowered.
      // Risk: a tag introduced in version 16 would fail to decode here.
      if (payload[0] === 0xff && payload[1]! > 0x0f) payload[1] = 0x0f;
      this.emitter.emit("message", deserialize(payload));
    }
  }
}

/** Vitest pool that runs the test worker inside a katsudou host, so tests spawn real actors against forked storage. */
export const katsudouPool = (config: KatsudouPoolOptions) => ({
  name: "katsudou",
  createPoolWorker: (options: PoolOptions): PoolWorker => new KatsudouPoolWorker(options, config),
});
