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
  type ActorIdempotency,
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
import type { DaysCore, Root } from "./core.js";
import type { ActorView, StateData } from "./protocol.js";
import type { Detached } from "./store.js";

/** A `run()` call: the core's root, and the detached messages the root code itself sent, dropped if it fails. */
interface RunRoot {
  readonly core: Root;
  readonly own: Detached[];
}

const namedKey = (type: string, key: string): string => `${type}\0${key}`;

const cloneArgs = (args: readonly unknown[]): unknown[] =>
  cloneOrThrow([...args], (cause) => new ActorRuntimeError("Actor action arguments must be structuredClone-serializable", { cause }));

/**
 * The ActorRuntime that code outside any actor calls the actors of a {@link DaysCore} through, from inside
 * `run()`: a test process, or an app's fetch handler.
 */
export class CoreRuntime extends ActorRuntime {
  protected readonly core: DaysCore;
  readonly #provider: ActorContextProvider | undefined;
  readonly #roots = new AsyncLocalStorage<RunRoot>();
  readonly #refs = new WeakSet<object>();
  readonly #snapshots = new Map<string, { version: number; data: StateData }>();

  constructor(core: DaysCore, provider: ActorContextProvider | undefined) {
    super();
    this.core = core;
    this.#provider = provider;
  }

  /** Runs `work` as one root: detached messages it sends are delivered after it returns, and dropped if it throws. */
  async run<Result>(work: () => Result | Promise<Result>): Promise<Awaited<Result>> {
    if (this.#roots.getStore()) return await this.withActiveRuntime(work);
    const root: RunRoot = { core: this.core.root(), own: [] };
    try {
      const result = await this.#roots.run(root, () => this.withActiveRuntime(work));
      this.core.end(root.core, root.own);
      return result;
    } catch (error) {
      this.core.end(root.core, []);
      throw error;
    }
  }

  spawn<T extends Actor<unknown, unknown>>(Type: ActorConstructor<T>, input: ActorInput<T>, key?: string): Promise<ActorRef<T>> {
    return this.run(async () => {
      const type = actorTypeIdOrThrow(Type);
      const view = await this.core.spawn(type, input, key ?? null);
      return this.#remember<T>({ type, id: view.id }, view);
    });
  }

  resolve<T extends Actor<unknown, unknown>>(Type: ActorConstructor<T>, key: string): Promise<ActorRef<T> | null> {
    return this.run(async () => {
      const type = actorTypeIdOrThrow(Type);
      const view = this.core.resolve(type, key);
      return view && this.#remember<T>({ type, id: view.id }, view);
    });
  }

  refreshValues<T extends Actor<unknown, unknown>>(ref: ActorRef<T> | ActorDescriptor): Promise<ActorRef<T>> {
    return this.run(async () => {
      const target = { type: ref.type, id: ref.id };
      const view = this.core.read(target);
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
  invokeRefAction(ref: ActorDescriptor, actionName: string, args: unknown[], idempotency?: ActorIdempotency): Promise<unknown> {
    return this.run(async () => {
      const target = { type: ref.type, id: ref.id };
      const root = this.#roots.getStore();
      if (!root) throw new NoActiveTransactionError(`Call actor action ${actionName}`);
      const carried = this.#provider && cloneOrThrow(
        this.#provider.carry(),
        (cause) => new ActorRuntimeError("Actor context carried value must be structuredClone-serializable", { cause }),
      );
      const reply = await this.core.call(root.core, carried, target, actionName, cloneArgs(args), idempotency);
      this.#snapshots.set(namedKey(target.type, target.id), { version: reply.version, data: reply.snapshot });
      this.observeRead(target, reply.version, undefined, reply.changes);
      return this.#hydrate(reply.value);
    });
  }

  override invokeRefActionIdempotently(ref: ActorDescriptor, actionName: string, args: unknown[], idempotency: ActorIdempotency): Promise<unknown> {
    return this.invokeRefAction(ref, actionName, args, idempotency);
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
    else this.core.end(this.core.root(), [message]);
  }

  readSnapshotValue(ref: ActorDescriptor, key: string): unknown {
    const snapshot = this.#snapshots.get(namedKey(ref.type, ref.id));
    if (!snapshot) throw new ActorSnapshotUnavailableError(ref.id);
    this.observeRead(ref, snapshot.version, key);
    return deepFreeze(this.#hydrate(structuredClone(snapshot.data[key])));
  }

  /** Forgets the actor snapshots refs read, after the state they came from was dropped. */
  protected forgetSnapshots(): void {
    this.#snapshots.clear();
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
