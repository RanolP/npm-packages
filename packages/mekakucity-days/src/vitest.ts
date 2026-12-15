import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { DaysRuntime, type DaysContextOptions } from "./runtime.js";

export interface UseDaysOptions {
  /** Modules that define the actor classes, relative to the working directory. */
  readonly entry: string | readonly string[];
  /** The days host binary; defaults to the one built for this package. */
  readonly binary?: string;
  /**
   * Gives actors `this.ctx`: `provider` is the ActorContextProvider the test imports, and `export` of `module`
   * (relative to the working directory) is the same provider for the actor isolates.
   */
  readonly context?: DaysContextOptions;
}

/**
 * Starts a days host for this test file. Writes from `beforeAll` form the file's base state; every test runs on
 * a copy of it that is dropped afterwards, whether the test passed or not.
 */
export const useDays = (options: UseDaysOptions): (() => DaysRuntime) => {
  let runtime: DaysRuntime | undefined;
  const entries = (typeof options.entry === "string" ? [options.entry] : options.entry).map((path) => resolve(path));
  beforeAll(async () => {
    runtime = await DaysRuntime.start({
      entries,
      ...(options.binary ? { binary: options.binary } : {}),
      ...(options.context ? { context: { ...options.context, module: resolve(options.context.module) } } : {}),
    });
  });
  beforeEach(() => runtime?.fork());
  afterEach(() => runtime?.drop());
  afterAll(() => runtime?.[Symbol.asyncDispose]());
  return () => {
    if (!runtime) throw new Error("The days runtime is available in hooks and tests, after useDays starts it");
    return runtime;
  };
};
