// The CommonJS side of --modules. Runs once at isolate load when a modules directory is configured. File access goes
// through op_k_mod_* (read-only, confined to the module roots); native addons through op_k_napi_open. Static
// imports of a bare package get an ESM wrapper over the exports this loader computes (see modules.rs).
(() => {
  const core = Deno.core;
  const ops = core.ops;
  const root = ops.op_k_mod_root();
  const BUILTINS = ["assert", "assert/strict", "async_hooks", "buffer", "child_process", "console", "constants", "crypto",
    "events", "fs", "fs/promises", "module", "os", "path", "path/posix", "perf_hooks", "process", "querystring", "readline",
    "stream", "stream/promises", "string_decoder", "timers", "timers/promises", "tty", "url", "util", "util/types"];
  const builtinSet = new Set(BUILTINS);
  const cache = new Map();

  const dirname = (path) => { const at = path.lastIndexOf("/"); return at <= 0 ? "/" : path.slice(0, at); };
  const normalize = (path) => {
    const out = [];
    for (const part of path.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") out.pop(); else out.push(part);
    }
    return "/" + out.join("/");
  };
  const stat = (path) => ops.op_k_mod_stat(path);
  const tryFile = (path) => (stat(path) === 1 ? ops.op_k_mod_realpath(path) : null);
  const tryIndex = (path) => tryFile(path + "/index.js") ?? tryFile(path + "/index.json") ?? tryFile(path + "/index.node");
  const tryExt = (path) => tryFile(path) ?? tryFile(path + ".js") ?? tryFile(path + ".json") ?? tryFile(path + ".node") ?? tryFile(path + ".cjs");
  const readPackage = (dir) => (stat(dir + "/package.json") === 1 ? JSON.parse(ops.op_k_mod_read(dir + "/package.json")) : null);
  const tryDir = (path) => {
    if (stat(path) !== 2) return null;
    const pkg = readPackage(path);
    if (pkg && typeof pkg.main === "string") {
      const main = normalize(path + "/" + pkg.main);
      const found = tryExt(main) ?? tryIndex(main);
      if (found) return found;
    }
    return tryIndex(path);
  };

  const pick = (target) => {
    if (typeof target === "string") return target;
    if (Array.isArray(target)) {
      for (const item of target) { const found = pick(item); if (found) return found; }
      return null;
    }
    if (target && typeof target === "object") {
      for (const key of Object.keys(target)) {
        if (key === "node" || key === "require" || key === "default") { const found = pick(target[key]); if (found) return found; }
      }
    }
    return null;
  };
  const resolveExports = (pkg, subpath) => {
    let exp = pkg.exports;
    if (exp == null) return undefined;
    if (typeof exp === "string" || Array.isArray(exp) || !Object.keys(exp).some((key) => key.startsWith("."))) exp = { ".": exp };
    if (subpath in exp) return pick(exp[subpath]);
    for (const key of Object.keys(exp)) {
      const star = key.indexOf("*");
      if (star < 0) continue;
      const head = key.slice(0, star), tail = key.slice(star + 1);
      if (subpath.startsWith(head) && subpath.endsWith(tail) && subpath.length >= key.length - 1) {
        const target = pick(exp[key]);
        return target && target.replace("*", subpath.slice(head.length, subpath.length - tail.length));
      }
    }
    return null;
  };

  const notFound = (id, from) => {
    const error = new Error("Cannot find module '" + id + "'\nRequire stack:\n- " + from);
    error.code = "MODULE_NOT_FOUND";
    return error;
  };
  const packageName = (id) => {
    const parts = id.split("/");
    return id.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  };
  const resolveFrom = (dir, id) => {
    if (id.startsWith("./") || id.startsWith("../") || id.startsWith("/") || id === "." || id === "..") {
      const path = id.startsWith("/") ? normalize(id) : normalize(dir + "/" + id);
      const found = tryExt(path) ?? tryDir(path);
      if (found) return found;
      throw notFound(id, dir);
    }
    const bases = [];
    for (let at = dir; ; at = dirname(at)) {
      if (!at.endsWith("/node_modules")) bases.push(at === "/" ? "/node_modules" : at + "/node_modules");
      if (at === "/") break;
    }
    bases.push(root);
    const name = packageName(id);
    const subpath = "." + id.slice(name.length);
    for (const base of bases) {
      const packageDir = base + "/" + name;
      if (stat(packageDir) === 2) {
        const pkg = readPackage(packageDir);
        if (pkg && pkg.exports != null) {
          const target = resolveExports(pkg, subpath);
          const found = target && tryFile(normalize(packageDir + "/" + target));
          if (found) return found;
          const error = new Error("Package subpath '" + subpath + "' is not defined by exports in " + packageDir + "/package.json");
          error.code = "ERR_PACKAGE_PATH_NOT_EXPORTED";
          throw error;
        }
      }
      const found = tryExt(base + "/" + id) ?? tryDir(base + "/" + id);
      if (found) return found;
    }
    throw notFound(id, dir);
  };

  const builtin = (name) => {
    const namespace = core.createLazyLoader("node:" + name)();
    return namespace.default ?? namespace;
  };
  const openNode = (filename) => ops.op_k_napi_open(
    filename, globalThis, globalThis.Buffer.from, globalThis.reportError ?? ((error) => { console.error(error); }),
  );
  let dlopenReady = false;
  const ensureDlopen = () => {
    if (dlopenReady) return;
    dlopenReady = true;
    globalThis.process.dlopen = (module, filename) => { module.exports = openNode(filename); };
  };

  const makeRequire = (parent) => {
    const dir = parent.path;
    const require = (id) => {
      if (typeof id !== "string") throw new TypeError("The \"id\" argument must be of type string");
      if (id.startsWith("node:")) return builtin(id.slice(5));
      if (builtinSet.has(id)) return builtin(id);
      return load(resolveFrom(dir, id), parent);
    };
    require.resolve = (id) => (id.startsWith("node:") || builtinSet.has(id) ? id : resolveFrom(dir, id));
    require.cache = Object.create(null);
    return require;
  };

  const load = (filename, parent) => {
    const known = cache.get(filename);
    if (known) return known.exports;
    const module = { id: filename, filename, exports: {}, loaded: false, children: [], parent, path: dirname(filename), paths: [] };
    cache.set(filename, module);
    try {
      if (filename.endsWith(".json")) {
        module.exports = JSON.parse(ops.op_k_mod_read(filename));
      } else if (filename.endsWith(".node")) {
        ensureDlopen();
        globalThis.process.dlopen(module, filename);
      } else {
        let source = ops.op_k_mod_read(filename);
        if (source.startsWith("#!")) source = "//" + source;
        const wrapper = new Function("exports", "require", "module", "__filename", "__dirname", source + "\n//# sourceURL=file://" + filename);
        wrapper.call(module.exports, module.exports, makeRequire(module), module, filename, module.path);
      }
    } catch (error) {
      cache.delete(filename);
      throw error;
    }
    module.loaded = true;
    return module.exports;
  };

  const fromPath = (filename) => {
    const path = filename instanceof URL ? filename.pathname : String(filename).startsWith("file://") ? decodeURIComponent(new URL(filename).pathname) : String(filename);
    return { path: path.endsWith("/") ? path.slice(0, -1) || "/" : dirname(path) };
  };

  globalThis.__kModules = {
    exports: Object.create(null),
    createRequire(filename) { ensureDlopen(); return makeRequire(fromPath(filename)); },
    // Runs the package's CommonJS entry now (native init included) and returns its export names for the ESM wrapper.
    prepare(name) {
      ensureDlopen();
      const exported = makeRequire({ path: root })(name);
      this.exports[name] = exported;
      return exported !== null && (typeof exported === "object" || typeof exported === "function") ? Object.keys(exported) : [];
    },
    builtinModules: BUILTINS,
  };
})();
