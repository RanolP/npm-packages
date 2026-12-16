import {
  Actor,
  ActorContextUnavailableError,
  ActorKilledError,
  ActorReentrancyError,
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
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daysBinary } from "./binary.js";
import { bundleActors, type BundledContext } from "./bundle.js";
import { DaysHost } from "./host.js";
import type { ActorView, CallReply, HostRequest, InvokeBody, StateData } from "./protocol.js";

export interface DaysRuntimeOptions {
  /** Modules that define the actor classes. They are bundled into every actor isolate. */
  readonly entries: readonly string[];
  /** The days host binary; defaults to the one built for this package. */
  readonly binary?: string;
  /** Gives actors `this.ctx`. */
  readonly context?: DaysContextOptions;
}

/**
 * The ActorContextProvider of the actors. `provider.carry()` runs in the test process, where calls start;
 * `build()` runs in the actor isolates, from the `export` of `module`, which is bundled with the actors.
 */
export interface DaysContextOptions extends BundledContext {
  readonly provider: ActorContextProvider;
}

interface StoredActor {
  readonly type: string;
  readonly input: unknown;
  readonly snapshot: StateData;
  readonly version: number;
}

interface Detached {
  readonly target: ActorDescriptor;
  readonly action: string;
  readonly args: readonly unknown[];
  readonly dueAt: number;
}

interface Delivery extends Detached {
  readonly sequence: number;
}

/** Committed actors, named bindings and detached messages not yet delivered. Entries are never mutated. */
class Store {
  constructor(
    readonly actors = new Map<string, StoredActor>(),
    readonly named = new Map<string, string>(),
    public pending: readonly Delivery[] = [],
    public nextId = 1,
  ) {}

  fork(): Store {
    return new Store(new Map(this.actors), new Map(this.named), this.pending, this.nextId);
  }
}

/** Code outside any actor: a `run()` call, or one detached delivery. */
interface Root {
  /** Messages from committed actions; they survive a failure of the root. */
  readonly committed: Detached[];
  /** Messages the root code itself sent; dropped if it fails. */
  readonly own: Detached[];
}

/** Where a call chain started, for the callee's ActorContextProvider. */
interface Chain {
  readonly actors: ReadonlySet<string>;
  readonly carried: unknown;
  readonly origin: ActorDescriptor | undefined;
}

/** The action an actor is running. Its messages reach the root only if it commits. */
interface Frame {
  readonly root: Root;
  readonly chain: Chain;
  readonly outbox: { readonly target: ActorDescriptor; readonly action: string; readonly args: readonly unknown[]; readonly schedule: ActorDetachedSchedule }[];
}

const namedKey = (type: string, key: string): string => `${type}\0${key}`;

const cloneArgs = (args: readonly unknown[]): unknown[] =>
  cloneOrThrow([...args], (cause) => new ActorRuntimeError("Actor action arguments must be structuredClone-serializable", { cause }));

/**
 * Runs @mekakucity/actors with every actor in its own isolate of a days host process. This side owns the
 * actor contract: committed state and versions, named actors, one mailbox per actor, reentrancy, and detached
 * messages. Test code calls actors from inside `run()`.
 */
export class DaysRuntime extends ActorRuntime implements AsyncDisposable {
  readonly #host: DaysHost;
  readonly #directory: string;
  readonly #stores: Store[] = [new Store()];
  /** Actors whose isolate holds their committed state. */
  readonly #loaded = new Set<string>();
  /** Actors whose isolate ran code during the current fork; `drop()` forgets their isolates. */
  readonly #touched = new Set<string>();
  readonly #mailboxes = new Map<string, Promise<unknown>>();
  readonly #frames = new Map<string, Frame>();
  readonly #roots = new AsyncLocalStorage<Root>();
  readonly #refs = new WeakSet<object>();
  readonly #snapshots = new Map<string, { version: number; data: StateData }>();
  readonly #deliveries = new Set<Promise<unknown>>();
  readonly #provider: ActorContextProvider | undefined;
  #timer: NodeJS.Timeout | undefined;
  #sequence = 0;

  private constructor(binary: string, bundle: string, directory: string, provider: ActorContextProvider | undefined) {
    super();
    this.#directory = directory;
    this.#provider = provider;
    this.#host = new DaysHost(binary, bundle, (actor, request) => this.#answer(actor, request));
  }

  static async start(options: DaysRuntimeOptions): Promise<DaysRuntime> {
    const directory = await mkdtemp(join(tmpdir(), "days-"));
    const bundle = join(directory, "actors.js");
    const { context } = options;
    try {
      await bundleActors(options.entries, bundle, context && { module: context.module, export: context.export });
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    return new DaysRuntime(options.binary ?? daysBinary(), bundle, directory, context?.provider);
  }

  /** Runs `work` as one root: detached messages it sends are delivered after it returns, and dropped if it throws. */
  async run<Result>(work: () => Result | Promise<Result>): Promise<Awaited<Result>> {
    if (this.#roots.getStore()) return await this.withActiveRuntime(work);
    const root: Root = { committed: [], own: [] };
    try {
      const result = await this.#roots.run(root, () => this.withActiveRuntime(work));
      this.#schedule([...root.committed, ...root.own]);
      return result;
    } catch (error) {
      this.#schedule(root.committed);
      throw error;
    }
  }

  spawn<T extends Actor<unknown, unknown>>(Type: ActorConstructor<T>, input: ActorInput<T>, key?: string): Promise<ActorRef<T>> {
    return this.run(async () => {
      const type = actorTypeIdOrThrow(Type);
      const view = await this.#spawn(type, input, key ?? null);
      return this.#remember<T>({ type, id: view.id }, view);
    });
  }

  resolve<T extends Actor<unknown, unknown>>(Type: ActorConstructor<T>, key: string): Promise<ActorRef<T> | null> {
    return this.run(async () => {
      const type = actorTypeIdOrThrow(Type);
      const view = this.#resolve(type, key);
      return view && this.#remember<T>({ type, id: view.id }, view);
    });
  }

  refreshValues<T extends Actor<unknown, unknown>>(ref: ActorRef<T> | ActorDescriptor): Promise<ActorRef<T>> {
    return this.run(async () => {
      const target = { type: ref.type, id: ref.id };
      const view = this.#read(target);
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
      const root = this.#root(`Call actor action ${actionName}`);
      const carried = this.#provider && cloneOrThrow(
        this.#provider.carry(),
        (cause) => new ActorRuntimeError("Actor context carried value must be structuredClone-serializable", { cause }),
      );
      const reply = await this.#call(root, { actors: new Set(), carried, origin: undefined }, target, actionName, cloneArgs(args));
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
    else this.#schedule([message]);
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
    if (this.#stores.length > 1) throw new ActorRuntimeError("days runs one fork at a time; concurrent tests are not supported");
    if (this.#mailboxes.size > 0 || this.#deliveries.size > 0) throw new ActorRuntimeError("Cannot fork while an actor action is running");
    this.#stores.push(this.#store.fork());
  }

  /**
   * Waits for running actions, then drops the fork and the isolates of the actors that ran during it. The
   * others keep theirs: nothing ran in them, so they still hold the state the fork started from.
   */
  async drop(): Promise<void> {
    if (this.#stores.length === 1) throw new ActorRuntimeError("No fork to drop");
    while (this.#mailboxes.size > 0 || this.#deliveries.size > 0) {
      await Promise.allSettled([...this.#mailboxes.values(), ...this.#deliveries]);
    }
    this.#stores.pop();
    const touched = [...this.#touched];
    this.#touched.clear();
    for (const id of touched) this.#loaded.delete(id);
    this.#snapshots.clear();
    await this.#host.forget(touched);
    this.#arm();
  }

  readSnapshotValue(ref: ActorDescriptor, key: string): unknown {
    const snapshot = this.#snapshots.get(namedKey(ref.type, ref.id));
    if (!snapshot) throw new ActorSnapshotUnavailableError(ref.id);
    this.observeRead(ref, snapshot.version, key);
    return deepFreeze(this.#hydrate(structuredClone(snapshot.data[key])));
  }

  /** Stops deliveries and the host process, and removes the bundle. */
  async [Symbol.asyncDispose](): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#host.close();
    await rm(this.#directory, { recursive: true, force: true });
  }

  get #store(): Store {
    return this.#stores[this.#stores.length - 1]!;
  }

  #root(operation: string): Root {
    const root = this.#roots.getStore();
    if (!root) throw new NoActiveTransactionError(operation);
    return root;
  }

  async #spawn(type: string, input: unknown, key: string | null): Promise<ActorView> {
    const store = this.#store;
    const id = `actor_${store.nextId++}`;
    const cloned = cloneOrThrow(input, (cause) => new ActorRuntimeError("Actor input must be structuredClone-serializable", { cause }));
    this.#touch(id);
    const snapshot = await this.#host.invoke(id, { type, init: { input: cloned, snapshot: null, version: 0 } }) as StateData;
    this.#loaded.add(id);
    store.actors.set(id, { type, input: cloned, snapshot, version: 0 });
    if (key !== null) store.named.set(namedKey(type, key), id);
    return { id, version: 0, snapshot };
  }

  #resolve(type: string, key: string): ActorView | null {
    const id = this.#store.named.get(namedKey(type, key));
    const stored = id === undefined ? undefined : this.#store.actors.get(id);
    return id === undefined || !stored ? null : { id, version: stored.version, snapshot: stored.snapshot };
  }

  #read(target: ActorDescriptor): ActorView {
    const stored = this.#stored(target);
    return { id: target.id, version: stored.version, snapshot: stored.snapshot };
  }

  #stored(target: ActorDescriptor): StoredActor {
    const stored = this.#store.actors.get(target.id);
    if (!stored || stored.type !== target.type) throw new ActorKilledError(target.id);
    return stored;
  }

  /** Runs one action in the target's mailbox. Joins the mailbox synchronously, so callers keep their order. */
  #call(root: Root, chain: Chain, target: ActorDescriptor, action: string, args: readonly unknown[]): Promise<CallReply> {
    try {
      this.#stored(target);
    } catch (error) {
      return Promise.reject(error);
    }
    if (chain.actors.has(target.id)) return Promise.reject(new ActorReentrancyError(target.id));
    return this.#enqueue(target.id, async () => {
      const stored = this.#stored(target);
      const frame: Frame = { root, chain: { ...chain, actors: new Set([...chain.actors, target.id]) }, outbox: [] };
      this.#frames.set(target.id, frame);
      try {
        const { carried, origin } = chain;
        const value = await this.#invoke(target.id, stored, { type: target.type, action, args, carried, origin });
        const committedAt = Date.now();
        for (const message of frame.outbox) {
          root.committed.push({ ...message, dueAt: resolveDueAt(message.schedule, committedAt) });
        }
        const after = this.#stored(target);
        return { value, version: after.version, snapshot: after.snapshot };
      } finally {
        this.#frames.delete(target.id);
      }
    });
  }

  async #invoke(id: string, stored: StoredActor, body: InvokeBody): Promise<unknown> {
    this.#touch(id);
    if (!this.#loaded.has(id)) {
      await this.#host.invoke(id, { type: stored.type, init: { input: stored.input, snapshot: stored.snapshot, version: stored.version } });
      this.#loaded.add(id);
    }
    return this.#host.invoke(id, body);
  }

  #touch(id: string): void {
    if (this.#stores.length > 1) this.#touched.add(id);
  }

  #enqueue<Result>(id: string, work: () => Promise<Result>): Promise<Result> {
    const result = (this.#mailboxes.get(id) ?? Promise.resolve()).then(work);
    const tail = result.catch(() => {});
    this.#mailboxes.set(id, tail);
    void tail.then(() => {
      if (this.#mailboxes.get(id) === tail) this.#mailboxes.delete(id);
    });
    return result;
  }

  /** Answers an actor isolate. Only the running action of that actor may ask. */
  #answer(actor: string, request: HostRequest): unknown {
    const frame = this.#frames.get(actor);
    if (!frame) throw new NoActiveTransactionError(`Actor ${actor} ${request.op} outside an action`);
    switch (request.op) {
      case "commit": {
        const stored = this.#store.actors.get(actor);
        if (!stored) throw new ActorKilledError(actor);
        const version = stored.version + 1;
        this.#store.actors.set(actor, { ...stored, snapshot: request.state, version });
        return version;
      }
      case "spawn":
        return this.#spawn(request.type, request.input, request.key);
      case "resolve":
        return this.#resolve(request.type, request.key);
      case "read":
        return this.#read(request.target);
      case "call":
        return this.#call(frame.root, frame.chain, request.target, request.action, request.args);
      case "detach":
        frame.outbox.push({ target: request.target, action: request.action, args: request.args, schedule: request.schedule });
        return null;
    }
  }

  #schedule(messages: readonly Detached[]): void {
    if (messages.length === 0) return;
    const store = this.#store;
    store.pending = [...store.pending, ...messages.map((message) => ({ ...message, sequence: this.#sequence++ }))]
      .sort((left, right) => left.dueAt - right.dueAt || left.sequence - right.sequence);
    this.#arm();
  }

  #arm(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const next = this.#store.pending[0];
    if (!next) return;
    this.#timer = setTimeout(() => this.#deliverDue(), Math.max(0, next.dueAt - Date.now()));
    this.#timer.unref();
  }

  #deliverDue(): void {
    const store = this.#store;
    const now = Date.now();
    const due = store.pending.filter((message) => message.dueAt <= now);
    store.pending = store.pending.slice(due.length);
    for (const message of due) {
      const root: Root = { committed: [], own: [] };
      // A detached action carries no context, and starts a chain that originates at its actor.
      const chain: Chain = { actors: new Set(), carried: undefined, origin: message.target };
      const delivery = this.#call(root, chain, message.target, message.action, message.args)
        // A failed delivery is dropped; messages its action committed before failing still go out.
        .then(() => this.#schedule(root.committed), () => this.#schedule(root.committed))
        .finally(() => this.#deliveries.delete(delivery));
      this.#deliveries.add(delivery);
    }
    this.#arm();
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
