// katsudou-owned stand-in for ext:runtime/98_global_scope_shared.js, which console_esm.ts imports.
// console_esm.ts reads the global console from here; bootstrap.js has already put katsudou's methods on it.
export const windowOrWorkerGlobalScope = { console: { value: globalThis.console } };
