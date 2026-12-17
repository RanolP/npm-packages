import {
  Actor,
  ActorContextUnavailableError,
  ActorRuntime,
  ActorRuntimeError,
  ActorSelfRefUnavailableError,
  ActorSnapshotUnavailableError,
  NoActiveTransactionError,
  resolveDueAt,
  type ActorConstructor,
  type ActorContext,
  type ActorContextProvider,
  type ActorDescriptor,
  type ActorDetachedSchedule,
  type ActorInput,
  type ActorRef,
} from "@mekakucity/actors";
import {
  actorClassOf,
  actorClassOrThrow,
  actorRefSurfaceFor,
  actorTypeIdOrThrow,
  cloneOrThrow,
  createActorRef,
  deepFreeze,
  hydrateActorRefs,
  isActorDescriptor,
} from "@mekakucity/actors/runtime";
import { AsyncLocalStorage } from "node:async_hooks";
import { daysBinary } from "./binary.js";
import { cachedBundle, type BundledContext } from "./bundle.js";
import { DaysCore, type Root } from "./core.js";
import { DaysHost } from "./host.js";
import type { ActorView, StateData } from "./protocol.js";
import { MemoryStore, type DaysStore, type Detached } from "./store.js";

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

/** A `run()` call: the core's root, and the detached messages the root code itself sent, dropped if it fails. */
interface RunRoot {
  readonly core: Root;
  readonly own: Detached[];
}

const namedKey = (type: string, key: string): string => `${type}\0${key}`;

const cloneArgs = (args: readonly unknown[]): unknown[] =>
  cloneOrThrow([...args], (cause) => new ActorRuntimeError("Actor action arguments must be structuredClone-serializable", { cause }));

/**
 * Runs @mekakucity/actors with every actor in its own isolate of a days host process. A {@link DaysCore} in
 * this process owns the actor contract; this class is the ActorRuntime test code calls actors through, from
 * inside `run()`.
 */
export class DaysRuntime extends ActorRuntime implements AsyncDisposable {
  readonly #core: DaysCore;
  readonly #roots = new AsyncLocalStorage<RunRoot>();
  readonly #refs = new WeakSet<object>();
  readonly #snapshots = new Map<string, { version: number; data: StateData }>();
  readonly #provider: ActorContextProvider | undefined;

  private constructor(binary: string, bundle: string, provider: ActorContextProvider | undefined, store: DaysStore) {
    super();
    this.#provider = provider;
    this.#core = new DaysCore((onRequest) => new DaysHost(binary, bundle, onRequest), store);
  }

  static async start(options: DaysRuntimeOptions): Promise<DaysRuntime> {
    const { context } = options;
    const binary = options.binary ?? daysBinary();
    const bundle = await cachedBundle(options.entries, binary, context && { module: context.module, export: context.export });
    return new DaysRuntime(binary, bundle, context?.provider, options.store ?? new MemoryStore());
  }

  /** Runs `work` as one root: detached messages it sends are delivered after it returns, and dropped if it throws. */
  async run<Result>(work: () => Result | Promise<Result>): Promise<Awaited<Result>> {
    if (this.#roots.getStore()) return await this.withActiveRuntime(work);
    const root: RunRoot = { core: this.#core.root(), own: [] };
    try {
      const result = await this.#roots.run(root, () => this.withActiveRuntime(work));
      this.#core.end(root.core, root.own);
      return result;
    } catch (error) {
      this.#core.end(root.core, []);
      throw error;
    }
  }

  spawn<T extends Actor<unknown, unknown>>(Type: ActorConstructor<T>, input: ActorInput<T>, key?: string): Promise<ActorRef<T>> {
    return this.run(async () => {
      const type = actorTypeIdOrThrow(Type);
      const view = await this.#core.spawn(type, input, key ?? null);
      return this.#remember<T>({ type, id: view.id }, view);
    });
  }

  resolve<T extends Actor<unknown, unknown>>(Type: ActorConstructor<T>, key: string): Promise<ActorRef<T> | null> {
    return this.run(async () => {
      const type = actorTypeIdOrThrow(Type);
      const view = this.#core.resolve(type, key);
      return view && this.#remember<T>({ type, id: view.id }, view);
    });
  }

  refreshValues<T extends Actor<unknown, unknown>>(ref: ActorRef<T> | ActorDescriptor): Promise<ActorRef<T>> {
    return this.run(async () => {
      const target = { type: ref.type, id: ref.id };
      const view = this.#core.read(target);
      this.observeRead(target, view.version);
      return this.#remember<T>(target, view);
    });
  }

  selfDescriptorOf(): ActorDescriptor {
    throw new ActorSelfRefUnavailableError();
  }

  actorContextOf(): ActorContext {
    throw new ActorContextUnavailableError();
  }

  /** Outside `run()`, each call is its own root. */
  invokeRefAction(ref: ActorDescriptor, actionName: string, args: unknown[]): Promise<unknown> {
    return this.run(async () => {
      const target = { type: ref.type, id: ref.id };
      const root = this.#roots.getStore();
      if (!root) throw new NoActiveTransactionError(`Call actor action ${actionName}`);
      const carried = this.#provider && cloneOrThrow(
        this.#provider.carry(),
        (cause) => new ActorRuntimeError("Actor context carried value must be structuredClone-serializable", { cause }),
      );
      const reply = await this.#core.call(root.core, carried, target, actionName, cloneArgs(args));
      this.#snapshots.set(namedKey(target.type, target.id), { version: reply.version, data: reply.snapshot });
      this.observeRead(target, reply.version);
      return this.#hydrate(reply.value);
    });
  }

  invokeLocalAction(_instance: object, actionName: string): unknown {
    throw new NoActiveTransactionError(`Call action ${actionName} outside its owning actor`);
  }

  runDetached(ref: ActorDescriptor, actionName: string, args: unknown[], schedule: ActorDetachedSchedule): void {
    const message: Detached = {
      target: { type: ref.type, id: ref.id },
      action: actionName,
      args: cloneOrThrow(args, (cause) => new ActorRuntimeError("runDetached() arguments must be structuredClone-serializable", { cause })),
      dueAt: resolveDueAt(schedule, Date.now()),
    };
    // Outside `run()`, the send is its own root and commits at once.
    const root = this.#roots.getStore();
    if (root) root.own.push(message);
    else this.#core.end(this.#core.root(), [message]);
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
    this.#core.fork();
  }

  /**
   * Waits for running actions, then drops the fork and the isolates of the actors that ran during it. The
   * others keep theirs: nothing ran in them, so they still hold the state the fork started from.
   */
  async drop(): Promise<void> {
    await this.#core.drop();
    this.#snapshots.clear();
  }

  readSnapshotValue(ref: ActorDescriptor, key: string): unknown {
    const snapshot = this.#snapshots.get(namedKey(ref.type, ref.id));
    if (!snapshot) throw new ActorSnapshotUnavailableError(ref.id);
    this.observeRead(ref, snapshot.version, key);
    return deepFreeze(this.#hydrate(structuredClone(snapshot.data[key])));
  }

  /** Stops deliveries and the host process, then closes the store. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.#core.close();
  }

  #remember<T extends Actor<unknown, unknown>>(ref: ActorDescriptor, view: ActorView): ActorRef<T> {
    this.#snapshots.set(namedKey(ref.type, ref.id), { version: view.version, data: view.snapshot });
    return this.#makeRef<T>(ref);
  }

  #hydrate<Value>(value: Value): Value {
    return hydrateActorRefs(value, {
      isKnownRef: (candidate) => this.#refs.has(candidate),
      isDescriptor: (candidate): candidate is ActorDescriptor => isActorDescriptor(candidate, (type) => !!actorClassOf(type)),
      toRef: (descriptor) => this.#makeRef(descriptor),
    });
  }

  #makeRef<T extends Actor<unknown, unknown>>(descriptor: ActorDescriptor): ActorRef<T> {
    const ref = createActorRef<T>({ type: descriptor.type, id: descriptor.id }, actorRefSurfaceFor(actorClassOrThrow(descriptor.type)));
    this.#refs.add(ref);
    return ref;
  }
}
