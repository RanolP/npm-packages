export { Start } from "./isolate-start.js";

// A timer left running at load keeps running in every isolate.
setInterval(() => {
  const scope = globalThis as { ticks?: number };
  scope.ticks = (scope.ticks ?? 0) + 1;
}, 5);
