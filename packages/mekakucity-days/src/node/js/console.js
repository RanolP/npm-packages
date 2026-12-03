// katsudou-owned stand-in for ext:deno_web/01_console.js, which in deno is a shim over Rust console ops.
// Formatting is node's own inspect.js (vendor/node-inspect); this file keeps the two helpers
// the vendored web classes import. The Console class is deno's node port (internal/console/constructor.mjs).
(function () {
const { core, primordials } = __bootstrap;
const { ObjectDefineProperty, ReflectGetOwnPropertyDescriptor, ReflectGetPrototypeOf, SymbolFor } = primordials;
const nodeInspect = core.loadExtScript("ext:katsudou/node_inspect.js");
const { inspect, formatWithOptions, getStringWidth, stripVTControlCharacters } = nodeInspect;

const customInspect = SymbolFor("Deno.customInspect");

// From deno ext/web/01_console.js (MIT): a stand-in object carrying the class name and a subset of properties.
function createFilteredInspectProxy({ object, keys, evaluate }) {
  const cls = class {};
  if (object.constructor?.name) {
    ObjectDefineProperty(cls, "name", { __proto__: null, value: object.constructor.name });
  }
  const result = new cls();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const descriptor = evaluate
      ? getEvaluatedDescriptor(object, key)
      : (getDescendantPropertyDescriptor(object, key) ?? getEvaluatedDescriptor(object, key));
    ObjectDefineProperty(result, key, { __proto__: null, ...descriptor });
  }
  return result;

  function getDescendantPropertyDescriptor(object, key) {
    let propertyDescriptor = ReflectGetOwnPropertyDescriptor(object, key);
    if (!propertyDescriptor) {
      const prototype = ReflectGetPrototypeOf(object);
      if (prototype) propertyDescriptor = getDescendantPropertyDescriptor(prototype, key);
    }
    return propertyDescriptor;
  }

  function getEvaluatedDescriptor(object, key) {
    return { __proto__: null, configurable: true, enumerable: true, value: object[key] };
  }
}

return {
  colors: inspect.colors,
  createFilteredInspectProxy,
  customInspect,
  getStringWidth,
  inspect,
  inspectArgs: (args, options = {}) => formatWithOptions(options, ...args),
  stripVTControlCharacters,
  styles: inspect.styles,
};
})();
