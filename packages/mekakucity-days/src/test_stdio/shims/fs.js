import real from "knode:fs";
export * from "knode:fs";

const ops = globalThis.__ktest.ops;
const toPath = (value) => {
  if (value instanceof URL) return decodeURIComponent(value.pathname);
  return typeof value === "string" ? value : new TextDecoder().decode(value);
};
const missing = (syscall, path) => {
  const error = new Error("ENOENT: no such file or directory, " + syscall + " '" + path + "'");
  error.code = "ENOENT";
  error.errno = -2;
  error.syscall = syscall;
  error.path = path;
  return error;
};

export function readFileSync(file, options) {
  const path = toPath(file);
  const encoding = typeof options === "string" ? options : options?.encoding;
  let bytes;
  try {
    bytes = ops.op_k_test_read_file(path);
  } catch {
    throw missing("open", path);
  }
  return encoding ? new TextDecoder().decode(bytes) : globalThis.Buffer.from(bytes);
}

export function statSync(file, options) {
  const path = toPath(file);
  const [kind, size, mtimeMs] = ops.op_k_test_stat(path);
  if (kind === undefined) {
    if (options?.throwIfNoEntry === false) return undefined;
    throw missing("stat", path);
  }
  return {
    size,
    mtimeMs,
    mtime: new Date(mtimeMs),
    isFile: () => kind === 1,
    isDirectory: () => kind === 2,
    isSymbolicLink: () => false,
  };
}

export const lstatSync = statSync;
export const existsSync = (file) => ops.op_k_test_stat(toPath(file))[0] !== undefined;
export function realpathSync(file) {
  const path = toPath(file);
  try {
    return ops.op_k_test_realpath(path);
  } catch {
    throw missing("realpath", path);
  }
}
realpathSync.native = realpathSync;

export default { ...real, readFileSync, statSync, lstatSync, existsSync, realpathSync };
