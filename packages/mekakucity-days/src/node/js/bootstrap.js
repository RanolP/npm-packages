// katsudou bootstrap: the Deno namespace the vendored node polyfills read, and lazy node/web globals.
// Nothing here loads a polyfill until user code touches a name below.
(function () {
  const core = Deno.core;
  Deno.__kTimers = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval, clearTimeout: globalThis.clearTimeout, clearInterval: globalThis.clearInterval };
  const names = ["NotFound", "PermissionDenied", "ConnectionRefused", "ConnectionReset", "ConnectionAborted",
    "NotConnected", "AddrInUse", "AddrNotAvailable", "BrokenPipe", "AlreadyExists", "InvalidData", "TimedOut",
    "Interrupted", "WriteZero", "UnexpectedEof", "BadResource", "Http", "Busy", "NotSupported", "FilesystemLoop",
    "IsADirectory", "NetworkUnreachable", "NotADirectory", "NotCapable"];
  const errors = {};
  for (const name of names) {
    errors[name] = { [name]: class extends Error { constructor(message) { super(message); this.name = name; } } }[name];
  }
  const fsNames = ["chmod", "chmodSync", "chown", "chownSync", "copyFile", "copyFileSync", "create", "createSync",
    "cwd", "link", "linkSync", "lstat", "lstatSync", "makeTempDir", "makeTempDirSync", "makeTempFile",
    "makeTempFileSync", "mkdir", "mkdirSync", "open", "openSync", "readDir", "readDirSync", "readFile",
    "readFileSync", "readLink", "readLinkSync", "readTextFile", "readTextFileSync", "realPath", "realPathSync",
    "remove", "removeSync", "rename", "renameSync", "stat", "statSync", "symlink", "symlinkSync", "truncate",
    "truncateSync", "umask", "utime", "utimeSync", "writeFile", "writeFileSync", "writeTextFile",
    "writeTextFileSync", "FsFile"];
  const fs = () => core.loadExtScript("ext:deno_fs/30_fs.js");
  for (const name of fsNames) {
    Object.defineProperty(Deno, name, { configurable: true, enumerable: true, get: () => fs()[name] });
  }
  // process.platform/arch read core.build; fixed values keep an actor independent of the host it runs on.
  core.setBuildInfo("x86_64-unknown-linux-gnu");
  // node:process bootstraps itself (and turns process.nextTick on) from these arguments the first time it loads.
  globalThis.__bootstrap.internals.__nodeBootstrapArgs = {
    argv0: "node",
    denoArgs: [],
    denoVersion: { deno: "0.0.0", v8: "", typescript: "" },
    nodeDebug: "",
    runningOnMainThread: true,
  };
  const unavailable = (what) => () => { throw new Error("katsudou: " + what + " is not available in an actor"); };
  Object.assign(Deno, {
    errors,
    build: { os: "linux", arch: "x86_64", target: "x86_64-unknown-linux-gnu", vendor: "unknown", env: "gnu", standalone: false },
    env: {
      get: (key) => core.ops.op_get_env_no_permission_check(String(key)),
      toObject: () => core.ops.op_env_no_permission_check(),
      set: unavailable("Deno.env.set"),
      delete: unavailable("Deno.env.delete"),
    },
    version: { deno: "0.0.0-katsudou", v8: "", typescript: "" },
    pid: 1,
    ppid: 0,
    uid: () => 0,
    gid: () => 0,
    mainModule: "file:///actor/bundle.js",
    noColor: true,
    execPath: () => "/usr/local/bin/node",
    exit: unavailable("process.exit"),
    consoleSize: () => ({ columns: 80, rows: 24 }),
    osRelease: () => "6.0.0",
    systemMemoryInfo: () => ({ total: 0, free: 0, available: 0, buffers: 0, cached: 0, swapTotal: 0, swapFree: 0 }),
    addSignalListener: () => {},
    removeSignalListener: () => {},
    internal: {},
  });

  const lazyModule = (specifier, loader) => { let loaded; return () => (loaded ??= loader(specifier)); };
  const script = (specifier) => lazyModule(specifier, (s) => core.loadExtScript(s));
  const esm = (specifier) => lazyModule(specifier, core.createLazyLoader(specifier));
  const web = {
    url: script("ext:deno_web/00_url.js"),
    event: script("ext:deno_web/02_event.js"),
    abort: script("ext:deno_web/03_abort_signal.js"),
    text: script("ext:deno_web/08_text_encoding.js"),
    dom: script("ext:deno_web/01_dom_exception.js"),
    base64: script("ext:deno_web/05_base64.js"),
    buffer: esm("node:buffer"),
    process: esm("node:process"),
    timers: esm("node:timers"),
  };
  const lazyGlobal = (name, load, pick) => {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      enumerable: false,
      get() {
        const value = pick(load());
        Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
        return value;
      },
      set(value) {
        Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
      },
    });
  };
  for (const name of ["URL", "URLSearchParams"]) lazyGlobal(name, web.url, (m) => m[name]);
  for (const name of ["Event", "EventTarget", "CustomEvent", "ErrorEvent", "MessageEvent"]) lazyGlobal(name, web.event, (m) => m[name]);
  for (const name of ["AbortController", "AbortSignal"]) lazyGlobal(name, web.abort, (m) => m[name]);
  for (const name of ["TextEncoder", "TextDecoder"]) lazyGlobal(name, web.text, (m) => m[name]);
  lazyGlobal("DOMException", web.dom, (m) => m.DOMException);
  lazyGlobal("atob", web.base64, (m) => m.atob);
  lazyGlobal("btoa", web.base64, (m) => m.btoa);
  lazyGlobal("Buffer", web.buffer, (m) => m.Buffer);
  lazyGlobal("process", web.process, (m) => m.default);
  lazyGlobal("setImmediate", web.timers, (m) => m.setImmediate);
  lazyGlobal("clearImmediate", web.timers, (m) => m.clearImmediate);

  // console.* formats with node's inspect through deno's node-port Console; nothing loads until the first call.
  // time*/profile stay with the host console: they need a clock the journal does not own.
  let nodeConsole;
  const sink = (isErr) => ({ write: (text) => core.print(text, isErr), once() {}, removeListener() {}, on() {} });
  const getConsole = () => (nodeConsole ??= new (core.loadExtScript("ext:deno_node/internal/console/constructor.mjs").Console)({
    stdout: sink(false), stderr: sink(true), colorMode: false, ignoreErrors: false,
  }));
  for (const name of ["log", "info", "debug", "warn", "error", "dir", "dirxml", "trace", "assert", "count", "countReset", "group", "groupCollapsed", "groupEnd", "table"]) {
    Object.defineProperty(globalThis.console, name, {
      configurable: true, enumerable: true, writable: true,
      value: { [name]: (...args) => getConsole()[name](...args) }[name],
    });
  }

  globalThis.queueMicrotask = core.queueMicrotask ?? ((fn) => Promise.resolve().then(fn));
  globalThis.global = globalThis;
})();
