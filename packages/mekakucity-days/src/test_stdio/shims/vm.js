const { evalContext } = globalThis.__ktest;

const urlOf = (name) => {
  const text = typeof name === "string" && name ? name : "evalmachine.<anonymous>";
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return text;
  return text.startsWith("/") ? "file://" + encodeURI(text) : "file:///" + encodeURI(text);
};

export function runInThisContext(code, options) {
  const filename = typeof options === "string" ? options : options?.filename;
  const [result, error] = evalContext(String(code), urlOf(filename));
  if (error) throw error.thrown;
  return result;
}

export class Script {
  constructor(code, options) {
    this.code = String(code);
    this.options = options;
  }
  runInThisContext() {
    return runInThisContext(this.code, this.options);
  }
  runInContext() {
    return runInThisContext(this.code, this.options);
  }
  runInNewContext() {
    return runInThisContext(this.code, this.options);
  }
}

export const runInContext = (code, _context, options) => runInThisContext(code, options);
export const runInNewContext = (code, _context, options) => runInThisContext(code, options);
export const createContext = (object = {}) => object;
export const isContext = () => false;
export const compileFunction = (code, params = [], options) =>
  runInThisContext("(function (" + params.join(", ") + ") {" + code + "\n})", options);

export default { runInThisContext, runInContext, runInNewContext, createContext, isContext, compileFunction, Script };
