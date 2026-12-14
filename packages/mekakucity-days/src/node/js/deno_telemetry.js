// days-owned stand-in for deno_telemetry: every export is a function that throws when called.
(function () {
  const exports = {};
  return new Proxy(exports, {
    get(target, name) {
      if (name in target) return target[name];
      if (typeof name === "symbol" || name === "then") return undefined;
      return () => { throw new Error("days: deno_telemetry " + String(name) + " is not supported in days"); };
    },
  });
})()
