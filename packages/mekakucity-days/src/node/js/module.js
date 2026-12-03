// node:module for an actor: createRequire needs --modules (see modules.js); builtinModules and isBuiltin always work.
const builtins = ["assert", "assert/strict", "async_hooks", "buffer", "child_process", "console", "constants", "crypto",
  "events", "fs", "fs/promises", "module", "os", "path", "path/posix", "perf_hooks", "process", "querystring", "readline",
  "stream", "stream/promises", "string_decoder", "timers", "timers/promises", "tty", "url", "util", "util/types"];
export const builtinModules = builtins.slice();
export function isBuiltin(name) {
  name = String(name);
  return builtins.includes(name.startsWith("node:") ? name.slice(5) : name);
}
export function createRequire(filename) {
  if (!globalThis.__kModules) throw new Error("katsudou: createRequire needs a --modules directory for this app");
  return globalThis.__kModules.createRequire(filename);
}
export default { createRequire, builtinModules, isBuiltin };
