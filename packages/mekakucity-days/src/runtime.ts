import type { ActorContextProvider } from "@mekakucity/actors";
import type { BundledContext } from "./bundle.js";
import { DaysCore, type ActorIsolates } from "./core.js";
import { CoreRuntime } from "./core-runtime.js";
import { actorsHere } from "./here.js";
import type { HostRequestHandler } from "./link.js";
import type { FetchRetry } from "./protocol.js";
import { MemoryStore, type DaysStore } from "./store.js";

export interface DaysRuntimeOptions {
  /** Modules that define the actor classes. They are bundled into every actor isolate. */
  readonly entries: readonly string[];
  /** The days host binary; defaults to the one built for this package. */
  readonly binary?: string;
  /** Gives actors `this.ctx`. */
  readonly context?: DaysContextOptions;
  /** The actors' `process.env` and `cloudflare:workers` `env`, as a deploy's `env` gives an app's actors. None by default. */
  readonly env?: Readonly<Record<string, string>>;
  /** How the fetch calls of delivery and timer runs retry a failure that may pass. */
  readonly fetchRetry?: FetchRetry;
  /**
   * Runs each top-level action of a delivery or timer run again, in a fresh isolate, on what it recorded, and
   * throws from `drop()` and disposal how a rerun differed: what a restart would replay differently. For tests;
   * `useDays` turns it on. `DaysRuntime.here()` has none: its actors share module state with the test file, so a
   * rerun would not start where the first run did, and the test would see it.
   */
  readonly replayCheck?: boolean;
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

/** Whether this code runs in a days isolate, such as a test file that the days vitest pool runs. */
export const inDaysIsolate = (): boolean => typeof (globalThis as { __daysApp?: unknown }).__daysApp === "object";

/**
 * Runs @mekakucity/actors with every actor in its own isolate of a days host process. A {@link DaysCore} in
 * this process owns the actor contract; test code calls actors from inside `run()`.
 */
export class DaysRuntime extends CoreRuntime implements AsyncDisposable {
  private constructor(
    connect: (onRequest: HostRequestHandler) => ActorIsolates, provider: ActorContextProvider | undefined, store: DaysStore,
    options: Pick<DaysRuntimeOptions, "fetchRetry" | "replayCheck"> = {},
  ) {
    super(new DaysCore(connect, store, options), provider);
  }

  static async start(options: DaysRuntimeOptions): Promise<DaysRuntime> {
    const { context } = options;
    // Loaded here, so a days isolate, which has no child processes or esbuild, can load this module.
    const [{ daysBinary }, { cachedBundle }, { DaysHost }] = await Promise.all([
      import("./binary.js"), import("./bundle.js"), import("./host.js"),
    ]);
    const binary = options.binary ?? daysBinary();
    const bundle = await cachedBundle(options.entries, binary, context && { module: context.module, export: context.export });
    return new DaysRuntime(
      (onRequest) => new DaysHost(binary, bundle, onRequest, options.env), context?.provider, options.store ?? new MemoryStore(),
      { ...(options.fetchRetry ? { fetchRetry: options.fetchRetry } : {}), ...(options.replayCheck ? { replayCheck: true } : {}) },
    );
  }

  /**
   * Runs the actors in the days isolate this code runs in, where the caller loaded their classes, as `useDays`
   * does in a test file of the days vitest pool. Each actor keeps its own runtime, and every value between it
   * and the {@link DaysCore} goes through the codec, as between processes; module-level variables are shared.
   * @internal
   */
  static here(provider: ActorContextProvider | undefined): DaysRuntime {
    if (!inDaysIsolate()) throw new Error("DaysRuntime.here() runs actors in a days isolate; in Node, use DaysRuntime.start()");
    return new DaysRuntime(actorsHere(provider), provider, new MemoryStore());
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
