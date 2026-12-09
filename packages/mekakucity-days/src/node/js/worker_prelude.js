// Worker mode: bootstrap.js snapshots the timer globals, so they must exist first.
(() => {
  const core = Deno.core;
  const t = core.loadExtScript("ext:deno_web/02_timers.js");
  for (const name of ["setTimeout", "setInterval", "clearTimeout", "clearInterval"]) {
    Object.defineProperty(globalThis, name, { value: t[name], writable: true, configurable: true, enumerable: true });
  }
})();
