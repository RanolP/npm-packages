// katsudou-owned environment for node's lib/internal/util/inspect.js (vendor/node-inspect/inspect.js).
// Supplies the primordials, require() targets and internalBinding('util') that file reads. Nothing here is node source
// except the four internal/util helpers below (node v24.22.1 lib/internal/util.js, MIT), copied with the same bodies.
(function () {
const { core, primordials: denoPrimordials } = __bootstrap;
const { StringPrototypeReplace, FunctionPrototypeSymbolHasInstance, SymbolFor } = denoPrimordials;

// A name the file asks for that deno_core's primordials lack fails here by name, not as a later "x is not a function".
const primordials = new Proxy(Object.create(denoPrimordials), {
  get(target, key) {
    if (typeof key === "string" && key !== "then" && !(key in target)) {
      throw new Error("katsudou: node inspect needs primordial " + key + ", which deno_core does not define");
    }
    return key === "globalThis" ? globalView : target[key];
  },
});

// node loads inspect.js before it defines Buffer, URL, TextEncoder and the like, so its builtInObjects set (names
// whose toString counts as built-in, which makes %s print Buffer through inspect) lacks them. katsudou's lazy
// globals are present from the start, so inspect sees a view of globalThis without them.
const lateGlobals = new Set(["Buffer", "URL", "URLSearchParams", "Event", "EventTarget", "CustomEvent", "ErrorEvent",
  "MessageEvent", "AbortController", "AbortSignal", "TextEncoder", "TextDecoder", "DOMException", "Deno"]);
const globalView = Object.fromEntries(Object.getOwnPropertyNames(globalThis).filter((n) => !lateGlobals.has(n)).map((n) => [n, true]));

const types = { ...core.loadExtScript("ext:deno_node/internal_binding/types.ts"), isExternal: () => false };

const colorRegExp = /\x1b\[\d\d?m/g;
function removeColors(str) {
  return StringPrototypeReplace(str, colorRegExp, "");
}
function isError(e) {
  return types.isNativeError(e) || FunctionPrototypeSymbolHasInstance(Error, e);
}
function join(output, separator) {
  let str = "";
  if (output.length !== 0) {
    const lastIndex = output.length - 1;
    for (let i = 0; i < lastIndex; i++) {
      str += output[i];
      str += separator;
    }
    str += output[lastIndex];
  }
  return str;
}

// Same detection as deno's internal/errors.ts: overflow once, remember the engine's message.
let maxStackErrorName;
let maxStackErrorMessage;
function isStackOverflowError(err) {
  if (maxStackErrorMessage === undefined) {
    try {
      (function overflowStack() { overflowStack(); })();
    } catch (error) {
      maxStackErrorMessage = error.message;
      maxStackErrorName = error.name;
    }
  }
  return err && err.name === maxStackErrorName && err.message === maxStackErrorMessage;
}

// V8 property filters and promise states, as node's util binding reports them.
const constants = { ALL_PROPERTIES: 0, ONLY_ENUMERABLE: 2, kPending: 0, kRejected: 2 };

const bindings = {
  util: {
    constants,
    getOwnNonIndexProperties: (object, filter) => core.ops.op_node_get_own_non_index_properties(object, filter),
    previewEntries: (object, isIterator) => core.ops.op_preview_entries(object, isIterator === true),
    getPromiseDetails: (promise) => core.getPromiseDetails(promise),
    // node: [target, handler] when asked for the full proxy, else the target; undefined for a non-proxy.
    getProxyDetails: (value, full = true) => {
      const details = core.getProxyDetails(value);
      if (details == null) return undefined;
      return full ? details : details[0];
    },
    // V8's constructor name for objects with no usable "constructor": plain "Object" for a null prototype.
    getConstructorName: () => "Object",
    getExternalValue: () => 0n,
  },
  // No ICU: node's own non-Intl getStringWidth runs, which differs from ICU only for some emoji sequences.
  config: { hasIntl: false },
};

const modules = {
  "internal/util": () => ({ customInspectSymbol: SymbolFor("nodejs.util.inspect.custom"), isError, join, removeColors }),
  "internal/errors": () => ({ isStackOverflowError }),
  "internal/util/types": () => types,
  "internal/assert": () => {
    function assert(value, message) {
      if (!value) throw new Error(message ?? "Assertion failed");
    }
    assert.fail = (message) => { throw new Error(message ?? "Failed"); };
    return assert;
  },
  // node lists its own builtin modules to tint their frames in stack traces; an actor has none.
  "internal/bootstrap/realm": () => ({ BuiltinModule: { exists: () => false } }),
  "internal/validators": () => ({
    ...core.loadExtScript("ext:deno_node/internal/validators.mjs"),
    kValidateObjectAllowArray: { allowArray: true },
  }),
  "internal/url": () => {
    const { pathToFileURL } = core.loadExtScript("ext:deno_node/url.ts");
    return { URL: globalThis.URL, pathToFileURL };
  },
  // globalThis.Buffer is the lazy global that loads node:buffer on first read; only formatArrayBuffer needs it.
  buffer: () => ({ Buffer: globalThis.Buffer }),
};

const cache = { __proto__: null };
function require(name) {
  if (!(name in modules)) throw new Error("katsudou: node inspect requires unknown module " + name);
  return (cache[name] ??= modules[name]());
}
function internalBinding(name) {
  if (!(name in bindings)) throw new Error("katsudou: node inspect needs internalBinding('" + name + "')");
  return bindings[name];
}

return { primordials, require, internalBinding };
})();
