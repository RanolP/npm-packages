import type { BundledContext } from "./bundle.js";

/**
 * Bundles the actor modules into `outfile`. It loads esbuild only when called, so a days isolate, which has neither
 * esbuild nor a file system, can import this module, as a test file of the days vitest pool does.
 */
export const bundleActors = async (entries: readonly string[], outfile: string, context?: BundledContext): Promise<void> =>
  (await import("./bundle.js")).bundleActors(entries, outfile, context);
export type { BundledContext } from "./bundle.js";
export { DaysRuntime } from "./runtime.js";
export type { DaysContextOptions, DaysRuntimeOptions } from "./runtime.js";
export type { FetchRetry } from "./protocol.js";
export { MemoryStore } from "./store.js";
export type { DaysStore, Delivery, Detached, StoredActor, StoreWrite } from "./store.js";
