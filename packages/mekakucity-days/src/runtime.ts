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
  isTimer,
} from "@mekakucity/actors/runtime";
import { AsyncLocalStorage } from "node:async_hooks";
import { daysBinary } from "./binary.js";
import { cachedBundle, type BundledContext } from "./bundle.js";
import { DaysHost } from "./host.js";
import type { ActorView, CallReply, HostRequest, InvokeBody, StateData } from "./protocol.js";
import { MemoryStore, type DaysStore, type Detached, type StoredActor, type StoredTimer } from "./store.js";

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

/** Code outside any actor: a `run()` call, or one detached delivery. */
interface Root {
  /**
   * Store sequences of the messages committed actions sent. They are stored with the action's last commit, so
   * they survive a failure of the root and a restart, but go out only once the root ended.
   */
  readonly committed: number[];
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
  /** The queued message this action delivers; it leaves the store with the action's last commit. */
  readonly delivers: number | undefined;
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
  readonly #stores: DaysStore[];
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
  /** Sequences of the queued messages being delivered; they leave the store once their delivery settles. */
  readonly #inFlight = new Set<number>();
  /** Sequences of stored messages whose root has not ended yet. */
  readonly #held = new Set<number>();
  /** Timers being run, as `actor\0field`. */
  readonly #firing = new Set<string>();
  /** Timers whose run ended without changing their field, as `actor\0field`; they wait for a restart. */
  readonly #stuck = new Set<string>();
  readonly #provider: ActorContextProvider | undefined;
  #timer: NodeJS.Timeout | undefined;

  private constructor(binary: string, bundle: string, provider: ActorContextProvider | undefined, store: DaysStore) {
    super();
    this.#provider = provider;
    this.#stores = [store];
    this.#host = new DaysHost(binary, bundle, (actor, request) => this.#answer(actor, request));
    // Messages a previous runtime left queued in the store.
    this.#arm();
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
    const root: Root = { committed: [], own: [] };
    try {
      const result = await this.#roots.run(root, () => this.withActiveRuntime(work));
      this.#release(root.committed);
      this.#schedule(root.own);
      return result;
    } catch (error) {
      this.#release(root.committed);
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
    this.#stores.pop()!.close();
    const touched = [...this.#touched];
    this.#touched.clear();
    for (const id of touched) this.#loaded.delete(id);
    this.#snapshots.clear();
    this.#held.clear();
    this.#stuck.clear();
    await this.#host.forget(touched);
    this.#arm();
  }

  readSnapshotValue(ref: ActorDescriptor, key: string): unknown {
    const snapshot = this.#snapshots.get(namedKey(ref.type, ref.id));
    if (!snapshot) throw new ActorSnapshotUnavailableError(ref.id);
    this.observeRead(ref, snapshot.version, key);
    return deepFreeze(this.#hydrate(structuredClone(snapshot.data[key])));
  }

  /** Stops deliveries and the host process, then closes the store. */
  async [Symbol.asyncDispose](): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#host.close();
    for (const store of this.#stores.splice(0).reverse()) store.close();
  }

  get #store(): DaysStore {
    return this.#stores[this.#stores.length - 1]!;
  }

  #root(operation: string): Root {
    const root = this.#roots.getStore();
    if (!root) throw new NoActiveTransactionError(operation);
    return root;
  }

  async #spawn(type: string, input: unknown, key: string | null): Promise<ActorView> {
    const store = this.#store;
    const id = store.newId();
    const cloned = cloneOrThrow(input, (cause) => new ActorRuntimeError("Actor input must be structuredClone-serializable", { cause }));
    this.#touch(id);
    const snapshot = await this.#host.invoke(id, { type, init: { input: cloned, snapshot: null, version: 0 } }) as StateData;
    this.#loaded.add(id);
    store.create(id, { type, input: cloned, snapshot }, key);
    return { id, version: 0, snapshot };
  }

  #resolve(type: string, key: string): ActorView | null {
    const id = this.#store.named(type, key);
    const stored = id === undefined ? undefined : this.#store.actor(id);
    return id === undefined || !stored ? null : { id, version: stored.version, snapshot: stored.snapshot };
  }

  #read(target: ActorDescriptor): ActorView {
    const stored = this.#stored(target);
    return { id: target.id, version: stored.version, snapshot: stored.snapshot };
  }

  #stored(target: ActorDescriptor): StoredActor {
    const stored = this.#store.actor(target.id);
    if (!stored || stored.type !== target.type) throw new ActorKilledError(target.id);
    return stored;
  }

  /** Runs one action in the target's mailbox. Joins the mailbox synchronously, so callers keep their order. */
  #call(
    root: Root, chain: Chain, target: ActorDescriptor, action: string, args: readonly unknown[], delivers?: number,
    timer?: string,
  ): Promise<CallReply> {
    try {
      this.#stored(target);
    } catch (error) {
      return Promise.reject(error);
    }
    if (chain.actors.has(target.id)) return Promise.reject(new ActorReentrancyError(target.id));
    return this.#enqueue(target.id, async () => {
      const stored = this.#stored(target);
      const frame: Frame = { root, chain: { ...chain, actors: new Set([...chain.actors, target.id]) }, delivers, outbox: [] };
      this.#frames.set(target.id, frame);
      try {
        const { carried, origin } = chain;
        // The action's last commit stored or dropped the messages it sent.
        const value = await this.#invoke(target.id, stored, {
          type: target.type, action, args, carried, origin, ...(timer === undefined ? {} : { timer }),
        });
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
        const stored = this.#store.actor(actor);
        if (!stored) throw new ActorKilledError(actor);
        const { changed, end } = request;
        // A commit with no changes only carries messages, and keeps the version for read observers.
        const version = Object.keys(changed).length > 0 ? stored.version + 1 : stored.version;
        const committedAt = Date.now();
        const sent = frame.outbox.splice(0);
        const send = end === "return"
          ? sent.map(({ schedule, ...message }) => ({ ...message, dueAt: resolveDueAt(schedule, committedAt) }))
          : [];
        // The last commit of a delivered action settles its message in the same write, so a restart never runs
        // an action twice once it finished.
        const sequences = this.#store.write({
          ...(version === stored.version ? {} : { commit: { actor, changed, version } }),
          send,
          ...(end && frame.delivers !== undefined ? { settle: frame.delivers } : {}),
        });
        for (const sequence of sequences) this.#held.add(sequence);
        frame.root.committed.push(...sequences);
        // The commit may have stored, replaced or cleared a timer.
        this.#arm();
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
    this.#store.write({ send: messages });
    this.#arm();
  }

  /** Lets the messages of an ended root go out. */
  #release(sequences: readonly number[]): void {
    for (const sequence of sequences) this.#held.delete(sequence);
    this.#arm();
  }

  #deliverable(sequence: number): boolean {
    return !this.#inFlight.has(sequence) && !this.#held.has(sequence);
  }

  #arm(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const message = this.#store.pending().find((candidate) => this.#deliverable(candidate.sequence));
    const timer = this.#store.timers().find((candidate) => this.#runnable(candidate));
    const next = Math.min(message?.dueAt ?? Infinity, timer?.at ?? Infinity);
    if (next === Infinity) return;
    this.#timer = setTimeout(() => this.#deliverDue(), Math.max(0, next - Date.now()));
    this.#timer.unref();
  }

  #deliverDue(): void {
    const now = Date.now();
    const due = this.#store.pending().filter((message) => message.dueAt <= now && this.#deliverable(message.sequence));
    for (const message of due) {
      this.#inFlight.add(message.sequence);
      const root: Root = { committed: [], own: [] };
      // A detached action carries no context, and starts a chain that originates at its actor.
      const chain: Chain = { actors: new Set(), carried: undefined, origin: message.target };
      // A failed delivery is dropped; messages its action committed before failing still go out. The action's
      // last commit already settled the message if it wrote anything; this settles it otherwise.
      const settle = () => {
        this.#inFlight.delete(message.sequence);
        this.#store.write({ settle: message.sequence });
        this.#release(root.committed);
      };
      const delivery = this.#call(root, chain, message.target, message.action, message.args, message.sequence)
        .then(settle, settle)
        .finally(() => this.#deliveries.delete(delivery));
      this.#deliveries.add(delivery);
    }
    for (const due of this.#store.timers().filter((candidate) => candidate.at <= now && this.#runnable(candidate))) {
      this.#fire(due);
    }
    this.#arm();
  }

  /** Runs a due timer's action as its own root. Its run clears, replaces or retries the timer in its field. */
  #fire({ actor, field }: StoredTimer): void {
    const key = namedKey(actor, field);
    const stored = this.#store.actor(actor);
    const timer = stored?.snapshot[field];
    if (!stored || !isTimer(timer)) {
      this.#stuck.add(key);
      return;
    }
    this.#firing.add(key);
    const target = { type: stored.type, id: actor };
    const root: Root = { committed: [], own: [] };
    // Like a detached action, a timer's run carries no context and starts a chain that originates at its actor.
    const chain: Chain = { actors: new Set(), carried: undefined, origin: target };
    const settle = (error?: unknown) => {
      this.#firing.delete(key);
      if (this.#store.actor(actor)?.snapshot[field] === timer) {
        // The run failed before the isolate could write its field, so running it again would fail the same way.
        this.#stuck.add(key);
        console.error(`days: timer ${field} of actor ${actor} could not run`, error);
      }
      this.#release(root.committed);
    };
    const run = this.#call(root, chain, target, timer.$timer, timer.params, undefined, field)
      .then(() => settle(), settle)
      .finally(() => this.#deliveries.delete(run));
    this.#deliveries.add(run);
  }

  #runnable({ actor, field }: StoredTimer): boolean {
    const key = namedKey(actor, field);
    return !this.#firing.has(key) && !this.#stuck.has(key);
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
