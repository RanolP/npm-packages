// The Node built-ins vitest's worker imports that a days app isolate does not have. Each is as much as the worker
// uses: files go to the pool through the channel, and the rest throws by name when called.
import { format, inspect } from "node:util";
import * as path from "pathe";
import { ask } from "./channel.js";

const unavailable = (name: string) => (): never => {
  throw new Error(`${name} is not available in days isolates`);
};

const fileURLToPath = (url: string | URL): string => {
  const parsed = new URL(url);
  if (parsed.protocol !== "file:") throw new TypeError(`${String(url)} is not a file URL`);
  return decodeURIComponent(parsed.pathname);
};

const pathToFileURL = (file: string): URL => {
  const url = new URL("file:///");
  url.pathname = path.resolve(file).replace(/%/g, "%25");
  return url;
};

const encoding = (options: unknown): string | undefined =>
  typeof options === "string" ? options : (options as { encoding?: string } | undefined)?.encoding;

const promises = {
  async readFile(file: string | URL, options?: unknown): Promise<string | Uint8Array> {
    const text = (await ask({ t: "readFile", path: String(file instanceof URL ? fileURLToPath(file) : file) })) as string;
    return encoding(options) ? text : new TextEncoder().encode(text);
  },
  async writeFile(file: string | URL, data: string | Uint8Array): Promise<void> {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    await ask({ t: "writeFile", path: String(file instanceof URL ? fileURLToPath(file) : file), text });
  },
  async mkdir(dir: string): Promise<void> {
    await ask({ t: "mkdir", path: dir });
  },
  async unlink(file: string): Promise<void> {
    await ask({ t: "unlink", path: file });
  },
  stat: unavailable("node:fs/promises stat"),
  readdir: unavailable("node:fs/promises readdir"),
  rm: unavailable("node:fs/promises rm"),
  rename: unavailable("node:fs/promises rename"),
  copyFile: unavailable("node:fs/promises copyFile"),
  access: unavailable("node:fs/promises access"),
};

/** A synchronous node:fs call, which the isolate cannot make: it reaches files only through the pool. */
const synchronous = (name: string) => (): never => {
  throw new Error(
    `node:fs ${name} is not available in days isolates; import the file with \`?raw\` or read it with node:fs/promises`,
  );
};

const fs = {
  promises,
  ...promises,
  existsSync: synchronous("existsSync"),
  readFileSync: synchronous("readFileSync"),
  writeFileSync: synchronous("writeFileSync"),
  statSync: synchronous("statSync"),
  realpathSync: synchronous("realpathSync"),
  mkdirSync: synchronous("mkdirSync"),
  readdirSync: synchronous("readdirSync"),
};

const builtinModules = [
  "assert", "async_hooks", "buffer", "child_process", "console", "crypto", "events", "fs", "fs/promises", "module",
  "os", "path", "perf_hooks", "process", "stream", "timers", "timers/promises", "tty", "url", "util", "v8", "vm",
  "worker_threads",
];

const isBuiltin = (id: string): boolean => id.startsWith("node:") || builtinModules.includes(id);

const createRequire = (url: string | URL) => {
  const require = (id: string): never => {
    throw new Error(`require("${id}") from ${String(url)} is not available in days isolates; import it instead`);
  };
  return Object.assign(require, { resolve: require, cache: {} });
};

/** Runs code in the isolate's global scope. `filename` names it in stack traces, where vi.mock finds its caller. */
const runInThisContext = (code: string, options?: { filename?: string }): unknown =>
  (0, eval)(options?.filename ? `${code}\n//# sourceURL=${options.filename}` : code);

const setImmediate = (callback: (...args: unknown[]) => void, ...args: unknown[]) => setTimeout(callback, 0, ...args);

interface Writable {
  write(chunk: string, encoding: string, callback: () => void): void;
}

/** A Writable that hands each chunk to its `write` option, as vitest's console capture makes them. */
class Stream implements Writable {
  readonly #write: Writable["write"] | undefined;
  constructor(options: { write?: Writable["write"] } = {}) {
    this.#write = options.write;
  }
  write(chunk: string, encoding = "utf8", callback: () => void = () => {}): boolean {
    this.#write?.call(this, chunk, encoding, callback);
    return true;
  }
  on(): this {
    return this;
  }
  once(): this {
    return this;
  }
  emit(): boolean {
    return false;
  }
}

/** node:console's Console over two streams: what vitest's console capture builds for each test file. */
class Console {
  readonly #stdout: Writable;
  readonly #stderr: Writable;
  readonly #indentStep: number;
  #indent = "";
  readonly #counts = new Map<string, number>();
  readonly #timers = new Map<string, number>();

  constructor(options: { stdout: Writable; stderr?: Writable; groupIndentation?: number }) {
    this.#stdout = options.stdout;
    this.#stderr = options.stderr ?? options.stdout;
    this.#indentStep = options.groupIndentation ?? 2;
    for (const key of Object.getOwnPropertyNames(Console.prototype)) {
      const value = (this as unknown as Record<string, unknown>)[key];
      if (key !== "constructor" && typeof value === "function") (this as unknown as Record<string, unknown>)[key] = value.bind(this);
    }
  }

  #print(stream: Writable, args: unknown[]): void {
    const text = format(...args).split("\n").map((line) => this.#indent + line).join("\n");
    stream.write(`${text}\n`, "utf8", () => {});
  }

  log(...args: unknown[]): void {
    this.#print(this.#stdout, args);
  }
  info(...args: unknown[]): void {
    this.#print(this.#stdout, args);
  }
  debug(...args: unknown[]): void {
    this.#print(this.#stdout, args);
  }
  warn(...args: unknown[]): void {
    this.#print(this.#stderr, args);
  }
  error(...args: unknown[]): void {
    this.#print(this.#stderr, args);
  }
  trace(...args: unknown[]): void {
    const stack = new Error().stack?.split("\n").slice(2).join("\n") ?? "";
    this.#print(this.#stderr, [`Trace: ${format(...args)}\n${stack}`]);
  }
  dir(value: unknown, options?: object): void {
    this.#print(this.#stdout, [inspect(value, options)]);
  }
  table(value: unknown): void {
    this.#print(this.#stdout, [inspect(value)]);
  }
  assert(condition: unknown, ...args: unknown[]): void {
    if (!condition) this.#print(this.#stderr, ["Assertion failed", ...args]);
  }
  group(...args: unknown[]): void {
    if (args.length > 0) this.log(...args);
    this.#indent += " ".repeat(this.#indentStep);
  }
  groupCollapsed(...args: unknown[]): void {
    this.group(...args);
  }
  groupEnd(): void {
    this.#indent = this.#indent.slice(this.#indentStep);
  }
  count(label = "default"): void {
    const count = (this.#counts.get(label) ?? 0) + 1;
    this.#counts.set(label, count);
    this.log(`${label}: ${count}`);
  }
  countReset(label = "default"): void {
    this.#counts.delete(label);
  }
  time(label = "default"): void {
    this.#timers.set(label, performance.now());
  }
  timeLog(label = "default", ...args: unknown[]): void {
    const start = this.#timers.get(label);
    if (start !== undefined) this.log(`${label}: ${(performance.now() - start).toFixed(3)}ms`, ...args);
  }
  timeEnd(label = "default"): void {
    this.timeLog(label);
    this.#timers.delete(label);
  }
}

const assert = Object.assign(
  (condition: unknown, message?: string): void => {
    if (!condition) throw new Error(message ?? "Assertion failed");
  },
  { ok: (condition: unknown, message?: string) => assert(condition, message) },
);

/** The shims by built-in name, without `node:`. */
export const modules: Record<string, object> = {
  assert,
  console: { Console },
  fs,
  "fs/promises": promises,
  module: { builtinModules, isBuiltin, createRequire, Module: class Module {} },
  path: { ...path, default: path, posix: path, win32: path },
  perf_hooks: { performance },
  stream: { Writable: Stream },
  timers: { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate: clearTimeout },
  "timers/promises": {
    setTimeout: <T>(ms: number, value?: T) => new Promise<T | undefined>((resolve) => setTimeout(() => resolve(value), ms)),
    setImmediate: <T>(value?: T) => new Promise<T | undefined>((resolve) => setTimeout(() => resolve(value), 0)),
  },
  url: { URL, URLSearchParams, fileURLToPath, pathToFileURL },
  v8: { startupSnapshot: { isBuildingSnapshot: () => false }, getHeapStatistics: unavailable("node:v8 getHeapStatistics") },
  vm: { runInThisContext, isContext: () => false, runInContext: unavailable("node:vm runInContext"), createContext: unavailable("node:vm createContext") },
  worker_threads: { isMainThread: true, parentPort: null, MessageChannel: unavailable("node:worker_threads MessageChannel"), Worker: unavailable("node:worker_threads Worker") },
  os: { hostname: () => "days", tmpdir: () => "/tmp", EOL: "\n" },
  tty: { isatty: () => false },
};
