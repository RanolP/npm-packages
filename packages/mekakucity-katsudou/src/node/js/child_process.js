// katsudou-owned node:child_process over the journaled process ops (process.rs). One process is one external op;
// stdout/stderr chunks and the exit arrive as journaled completion events through __kProcEvent.
import EventEmitter from "node:events";
import { Readable, Writable } from "node:stream";
import { Buffer } from "node:buffer";

const ops = Deno.core.ops;
const procs = new Map();

const unsupported = (label) => () => {
  throw new Error("katsudou: child_process." + label + " is not supported (only piped spawn, exec, execFile and their sync forms)");
};

const b64 = (text) => Buffer.from(text, "base64");

export class ChildProcess extends EventEmitter {
  constructor() {
    super();
    this.stdout = new Readable({ read() {} });
    this.stderr = new Readable({ read() {} });
    this.stdin = new Writable({
      write: (chunk, _encoding, done) => {
        try { ops.op_k_proc_input(this._id, Buffer.from(chunk), false); done(); } catch (error) { done(error); }
      },
      final: (done) => {
        try { ops.op_k_proc_input(this._id, new Uint8Array(0), true); done(); } catch (error) { done(error); }
      },
    });
    this.stdio = [this.stdin, this.stdout, this.stderr];
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.pid = undefined;
    this.spawnfile = undefined;
    this.spawnargs = [];
  }
  kill(signal = "SIGTERM") {
    const number = typeof signal === "number" ? signal : ({ SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 })[signal];
    if (number === undefined) throw new TypeError("katsudou: unsupported signal " + signal);
    if (this.exitCode !== null || this.signalCode !== null) return false;
    ops.op_k_proc_kill(this._id, number);
    this.killed = true;
    return true;
  }
  ref() {}
  unref() {}
}

const stdioKinds = (stdio) => {
  const list = typeof stdio === "string" ? [stdio, stdio, stdio] : Array.isArray(stdio) ? stdio : ["pipe", "pipe", "pipe"];
  for (const kind of list) {
    if (kind !== undefined && kind !== "pipe") throw new Error("katsudou: child_process stdio '" + kind + "' is not supported, only 'pipe'");
  }
};

const envOf = (env) => {
  const out = {};
  for (const [key, value] of Object.entries(env ?? {})) if (value !== undefined) out[key] = String(value);
  return out;
};

// shell: true / a shell name runs `<shell> -c <command>`. The shell is resolved through --path-allow like any other
// command (so "sh" must be allowed), and the command string is an argument, so it is part of the spawn intent.
const shellForm = (file, args, options) => {
  if (!options.shell) return [file, args];
  const shell = options.shell === true ? "sh" : String(options.shell);
  return [shell, ["-c", [String(file), ...args.map(String)].join(" ")]];
};

export function spawn(file, args, options) {
  if (!Array.isArray(args)) { options = args; args = []; }
  options = options ?? {};
  [file, args] = shellForm(file, args, options);
  stdioKinds(options.stdio);
  if (options.detached) throw new Error("katsudou: child_process detached is not supported");
  const child = new ChildProcess();
  child.spawnfile = String(file);
  child.spawnargs = [String(file), ...args.map(String)];
  child._id = ops.op_k_proc_spawn(String(file), args.map(String), String(options.cwd ?? "/scratch"), envOf(options.env));
  procs.set(child._id, child);
  return child;
}

globalThis.__kProcEvent = (event) => {
  const child = procs.get(event.id);
  if (!child) return;
  if (event.k === "chunk") {
    (event.fd === 2 ? child.stderr : child.stdout).push(b64(event.b64));
    return;
  }
  procs.delete(event.id);
  child.stdout.push(null);
  child.stderr.push(null);
  if (event.error) {
    const error = new Error("spawn " + child.spawnfile + " failed: " + event.error);
    error.code = "ENOENT";
    queueMicrotask(() => child.emit("error", error));
    return;
  }
  child.exitCode = event.code ?? null;
  child.signalCode = event.signal === null || event.signal === undefined ? null : signalName(event.signal);
  child.emit("exit", child.exitCode, child.signalCode);
  // 'close' follows once both output streams have been read to the end.
  let open = 2;
  const done = () => { if (--open === 0) child.emit("close", child.exitCode, child.signalCode); };
  for (const stream of [child.stdout, child.stderr]) {
    if (stream.readableEnded || stream.destroyed) done();
    else { stream.once("end", done); stream.once("close", () => {}); if (stream.listenerCount("data") === 0 && !stream.readableFlowing) stream.resume(); }
  }
};
globalThis.__kProcReset = () => procs.clear();

function signalName(number) {
  return ({ 1: "SIGHUP", 2: "SIGINT", 3: "SIGQUIT", 9: "SIGKILL", 15: "SIGTERM" })[number] ?? "SIG" + number;
}

const collect = (child, options, callback, label) => {
  const encoding = options.encoding === undefined ? "utf8" : options.encoding;
  const chunks = { out: [], err: [] };
  child.stdout.on("data", (chunk) => chunks.out.push(chunk));
  child.stderr.on("data", (chunk) => chunks.err.push(chunk));
  let failed = false;
  child.on("error", (error) => { failed = true; callback(error, "", ""); });
  child.on("close", (code, signal) => {
    if (failed) return;
    const shape = (list) => (encoding === "buffer" ? Buffer.concat(list) : Buffer.concat(list).toString(encoding));
    const stdout = shape(chunks.out), stderr = shape(chunks.err);
    if (code === 0 && signal === null) return callback(null, stdout, stderr);
    const error = new Error("Command failed: " + label + "\n" + (encoding === "buffer" ? "" : stderr));
    error.code = code; error.killed = child.killed; error.signal = signal; error.cmd = label; error.stdout = stdout; error.stderr = stderr;
    callback(error, stdout, stderr);
  });
  if (options.input !== undefined) child.stdin.end(options.input);
  return child;
};

export function execFile(file, args, options, callback) {
  if (typeof args === "function") { callback = args; args = []; options = {}; }
  else if (!Array.isArray(args)) { callback = options; options = args; args = []; }
  if (typeof options === "function") { callback = options; options = {}; }
  options = options ?? {};
  const child = spawn(file, args, options);
  return collect(child, options, callback ?? (() => {}), [file, ...args].join(" "));
}

export function exec(command, options, callback) {
  if (typeof options === "function") { callback = options; options = {}; }
  options = { ...(options ?? {}), shell: options?.shell ?? true };
  return execFile(command, [], options, callback);
}

const promisified = (fn) => (...args) => new Promise((resolve, reject) => {
  const child = fn(...args, (error, stdout, stderr) => {
    if (error) { error.stdout = stdout; error.stderr = stderr; reject(error); } else resolve({ stdout, stderr });
  });
  void child;
});
execFile[Symbol.for("nodejs.util.promisify.custom")] = promisified(execFile);
exec[Symbol.for("nodejs.util.promisify.custom")] = promisified((...args) => exec(...args));

export function spawnSync(file, args, options) {
  if (!Array.isArray(args)) { options = args; args = []; }
  options = options ?? {};
  [file, args] = shellForm(file, args, options);
  const input = options.input === undefined ? new Uint8Array(0) : Buffer.from(options.input);
  const result = ops.op_k_proc_sync(String(file), args.map(String), String(options.cwd ?? "/scratch"), envOf(options.env), input);
  const encoding = options.encoding === undefined || options.encoding === "buffer" ? null : options.encoding;
  const shape = (text) => (encoding ? b64(text).toString(encoding) : b64(text));
  if (result.error) {
    const error = new Error("spawnSync " + file + " failed: " + result.error);
    error.code = "ENOENT";
    return { status: null, signal: null, output: null, pid: 0, stdout: null, stderr: null, error };
  }
  const stdout = shape(result.stdout), stderr = shape(result.stderr);
  return {
    status: result.code ?? null,
    signal: result.signal === null || result.signal === undefined ? null : signalName(result.signal),
    output: [null, stdout, stderr], pid: 0, stdout, stderr,
  };
}

export function execFileSync(file, args, options) {
  if (!Array.isArray(args)) { options = args; args = []; }
  const result = spawnSync(file, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0 || result.signal) {
    const error = new Error("Command failed: " + [file, ...args].join(" "));
    error.status = result.status; error.signal = result.signal; error.stdout = result.stdout; error.stderr = result.stderr;
    throw error;
  }
  return result.stdout;
}

export function execSync(command, options) {
  return execFileSync(command, [], { ...(options ?? {}), shell: options?.shell ?? true });
}
export const fork = unsupported("fork");

export default { ChildProcess, spawn, exec, execFile, spawnSync, execFileSync, execSync, fork };
