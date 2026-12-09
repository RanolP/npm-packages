import { builtin, names } from "ktest:builtins";

const ops = globalThis.__ktest.ops;
const cache = Object.create(null);
export const builtinNames = names;

const toPath = (value) => {
  const text = String(value);
  return text.startsWith("file://") ? decodeURIComponent(new URL(text).pathname) : text;
};
const dirOf = (file) => file.slice(0, Math.max(file.lastIndexOf("/"), 0)) || "/";
const urlOf = (file) => "file://" + encodeURI(file);

function loadFile(file) {
  const known = cache[file];
  if (known) return known.exports;
  if (file.endsWith(".json")) {
    const parsed = { exports: JSON.parse(new TextDecoder().decode(ops.op_k_test_read_file(file))) };
    cache[file] = parsed;
    return parsed.exports;
  }
  const code = new TextDecoder().decode(ops.op_k_test_read_file(file)).replace(/^#!.*/, "");
  const mod = { exports: {}, id: file, filename: file, loaded: false, children: [], paths: [], path: dirOf(file) };
  cache[file] = mod;
  const [fn, error] = globalThis.__ktest.evalContext(
    "(function (exports, require, module, __filename, __dirname) {" + code + "\n})",
    urlOf(file),
  );
  if (error) {
    delete cache[file];
    throw error.thrown;
  }
  try {
    fn.call(mod.exports, mod.exports, makeRequire(mod.path), mod, file, mod.path);
  } catch (thrown) {
    delete cache[file];
    throw thrown;
  }
  mod.loaded = true;
  return mod.exports;
}

export function load(file) {
  return loadFile(file);
}

function makeRequire(dir) {
  const require = (specifier) => {
    const name = String(specifier);
    const bare = name.startsWith("node:") ? name.slice(5) : name;
    if (name.startsWith("node:") || names.includes(bare)) {
      const found = builtin(bare);
      if (found === undefined) throw new Error("Cannot find module '" + name + "'");
      return found;
    }
    return loadFile(ops.op_k_test_resolve(name, dir, true));
  };
  require.resolve = (specifier) => {
    const name = String(specifier);
    const bare = name.startsWith("node:") ? name.slice(5) : name;
    return names.includes(bare) ? name : ops.op_k_test_resolve(name, dir, true);
  };
  require.cache = cache;
  return require;
}

export function createRequire(from) {
  const file = toPath(from);
  return makeRequire(file.endsWith("/") ? file.slice(0, -1) : dirOf(file));
}
