export { Start } from "./isolate-start.js";

// A timer left running at load: such a bundle cannot be snapshotted, so every isolate evaluates it.
setInterval(() => {
  const scope = globalThis as { ticks?: number };
  scope.ticks = (scope.ticks ?? 0) + 1;
}, 5);
