import type { ActorContextProvider } from "@mekakucity/actors";
import { daysBinary } from "./binary.js";
import { cachedBundle, type BundledContext } from "./bundle.js";
import { DaysCore } from "./core.js";
import { CoreRuntime } from "./core-runtime.js";
import { DaysHost } from "./host.js";
import { MemoryStore, type DaysStore } from "./store.js";

export interface DaysRuntimeOptions {
  /** Modules that define the actor classes. They are bundled into every actor isolate. */
  readonly entries: readonly string[];
  /** The days host binary; defaults to the one built for this package. */
  readonly binary?: string;
  /** Gives actors `this.ctx`. */
  readonly context?: DaysContextOptions;
  /**
   * Where committed actors and queued detached messages live; defaults to a {@link MemoryStore}. The runtime
   * closes it when disposed. Pass a `SqliteStore` to keep them across restarts.
   */
  readonly store?: DaysStore;
}

/**
 * The ActorContextProvider of the actors. `provider.carry()` runs in the test process, where calls start;
 * `build()` runs in the actor isolates, from the `export` of `module`, which is bundled with the actors.
 */
export interface DaysContextOptions extends BundledContext {
  readonly provider: ActorContextProvider;
}

/**
 * Runs @mekakucity/actors with every actor in its own isolate of a days host process. A {@link DaysCore} in
 * this process owns the actor contract; test code calls actors from inside `run()`.
 */
export class DaysRuntime extends CoreRuntime implements AsyncDisposable {
  private constructor(binary: string, bundle: string, provider: ActorContextProvider | undefined, store: DaysStore) {
    super(new DaysCore((onRequest) => new DaysHost(binary, bundle, onRequest), store), provider);
  }

  static async start(options: DaysRuntimeOptions): Promise<DaysRuntime> {
    const { context } = options;
    const binary = options.binary ?? daysBinary();
    const bundle = await cachedBundle(options.entries, binary, context && { module: context.module, export: context.export });
    return new DaysRuntime(binary, bundle, context?.provider, options.store ?? new MemoryStore());
  }

  /**
   * Makes this the current runtime for `work` without opening a root, so `ActorRuntime.current()` and ref reads
   * work and each actor call commits on its own.
   */
  enter<Result>(work: () => Result): Result {
    return this.withActiveRuntime(work);
  }

  /** Switches to a copy of the committed state. One fork at a time; `drop()` returns to the state before it. */
  fork(): void {
    this.core.fork();
  }

  /**
   * Waits for running actions, then drops the fork and the isolates of the actors that ran during it. The
   * others keep theirs: nothing ran in them, so they still hold the state the fork started from.
   */
  async drop(): Promise<void> {
    await this.core.drop();
    this.forgetSnapshots();
  }

  /** Stops deliveries and the host process, then closes the store. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.core.close();
  }
}
