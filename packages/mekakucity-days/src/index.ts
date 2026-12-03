import { AsyncLocalStorage } from "node:async_hooks";
import * as Actors from "@mekakucity/actors";
import {
  Actor, ActorContextUnavailableError, ActorRuntime, ActorRuntimeError, ActorSnapshotUnavailableError, resolveDueAt,
  type ActorConstructor, type ActorContext, type ActorDescriptor, type ActorDetachedSchedule, type ActorInput, type ActorRef,
} from "@mekakucity/actors";
import {
  actorClassOf, actorClassOrThrow, actorRefSurfaceFor, actorTypeIdOrThrow, createActorRef,
  assertCloneableResultPrototypes, cloneOrThrow, createSnapshot, deepFreeze, hydrateActorRefs, isActorDescriptor, metadataFor, restoreState,
} from "@mekakucity/actors/runtime";

// V8 serialization preserves Map, Set, Date and BigInt across the native boundary.
declare const Deno: {
  readonly core: {
    readonly ops: {
      op_k_actor_self(): [string, string];
      op_k_actor_commit(state: Uint8Array): number;
      op_k_actor_spawn(type: string, input: Uint8Array, key: string): Promise<string>;
      op_k_actor_resolve(type: string, key: string): Promise<string | null>;
      op_k_actor_call(type: string, id: string, action: string, args: Uint8Array): Promise<Uint8Array>;
      op_k_actor_read(type: string, id: string): Promise<Uint8Array>;
      op_k_storage_fork(): Promise<void>;
      op_k_storage_drop(): Promise<void>;
      op_k_actor_detach(type: string, id: string, action: string, args: Uint8Array, kind: "after" | "at", value: number): void;
    };
    serialize(value: unknown): Uint8Array;
    deserialize(bytes: Uint8Array): unknown;
  };
};

declare global {
  var __katsudouContextProvider: ((descriptor: ActorDescriptor) => ActorContext | undefined) | undefined;
}

class KatsudouActorRuntimeImpl extends ActorRuntime {
  readonly #descriptor: ActorDescriptor;
  readonly #root: boolean;
  readonly #instance: Actor<unknown, unknown>;
  readonly #instances = new WeakMap<object, ActorDescriptor>();
  readonly #turn = new AsyncLocalStorage<ActorDescriptor>();
  readonly #refs = new WeakSet<object>();
  readonly #snapshots = new Map<string, { version: number; data: Record<string, unknown> }>();
  // Same-actor calls in flight; a commit inside one is tentative until the outermost action ends.
  #depth = 0;
  // Per-field encodings of the last committed state, to report which fields a commit changed.
  #committed = new Map<string, string>();

  constructor(type: string, id: string, snapshot?: Uint8Array, input?: Uint8Array) {
    super();
    // The empty descriptor is a days root transaction: code outside any actor (a worker handler) calling actors.
    this.#root = type === "" && id === "";
    const [selfType, selfId] = Deno.core.ops.op_k_actor_self();
    if (type !== selfType || id !== selfId) throw new ActorRuntimeError("Actor identity mismatch");
    this.#descriptor = { type, id };
    if (this.#root) {
      this.#instance = {} as Actor<unknown, unknown>;
      this.#instances.set(this.#instance, this.#descriptor);
      return;
    }
    const Type = actorClassOrThrow(type);
    this.#instance = this.withActiveRuntime(() => new Type(input ? Deno.core.deserialize(input) : {}));
    this.#instances.set(this.#instance, this.#descriptor);
    if (snapshot) restoreState(this.#record(), snapshotData(snapshot), (value) => this.#hydrate(value));
    this.#committed = this.#fields(this.#snapshotData());
  }

  captureState(): Uint8Array {
    return Deno.core.serialize(createSnapshot(this.#record()).data);
  }

  #record() {
    return { id: this.#descriptor.id, instance: this.#instance, snapshot: {} };
  }

  run<Result>(work: () => Result | Promise<Result>): Promise<Awaited<Result>> {
    return Promise.resolve(this.withActiveRuntime(work));
  }

  async spawn<T extends Actor<unknown, unknown>>(
    Type: ActorConstructor<T>, input: ActorInput<T>, key?: string,
  ): Promise<ActorRef<T>> {
    this.#commit();
    const type = actorTypeIdOrThrow(Type);
    const id = await Deno.core.ops.op_k_actor_spawn(type, Deno.core.serialize(input), key ?? "");
    const descriptor = { type, id };
    await this.#read(descriptor);
    return this.#makeRef<T>(descriptor);
  }

  async resolve<T extends Actor<unknown, unknown>>(
    Type: ActorConstructor<T>, key: string,
  ): Promise<ActorRef<T> | null> {
    this.#commit();
    const type = actorTypeIdOrThrow(Type);
    const id = await Deno.core.ops.op_k_actor_resolve(type, key);
    if (id === null) return null;
    const descriptor = { type, id };
    await this.#read(descriptor);
    return this.#makeRef<T>(descriptor);
  }

  async refreshValues<T extends Actor<unknown, unknown>>(ref: ActorRef<T> | ActorDescriptor): Promise<ActorRef<T>> {
    this.#commit();
    const version = await this.#read(ref);
    this.observeRead(ref, version);
    return this.#makeRef<T>(ref);
  }

  selfDescriptorOf(instance: object): ActorDescriptor {
    const descriptor = this.#instances.get(instance);
    if (!descriptor) throw new Actors.ActorSelfRefUnavailableError();
    return descriptor;
  }

  actorContextOf(instance: object): ActorContext {
    const descriptor = this.#instances.get(instance);
    if (!descriptor || descriptor !== this.#turn.getStore()) throw new ActorContextUnavailableError();
    const context = globalThis.__katsudouContextProvider?.(descriptor);
    if (context === undefined) throw new ActorContextUnavailableError("No ActorContextProvider is configured");
    return context;
  }

  async invokeRefAction(ref: ActorDescriptor, actionName: string, args: unknown[]): Promise<unknown> {
    if (this.#isSelf(ref)) return this.invokeLocalAction(this.#instance, actionName, args, () => this.#invokeLocal(actionName, args));
    this.#commit();
    const bytes = await Deno.core.ops.op_k_actor_call(ref.type, ref.id, actionName, Deno.core.serialize(args));
    const reply: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (reply && typeof reply === "object" && "ok" in reply) {
      if (reply.ok === true && "value" in reply && Array.isArray(reply.value)
        && reply.value.every((byte: unknown) => typeof byte === "number" && Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
        const value = this.#hydrate(Deno.core.deserialize(Uint8Array.from(reply.value)));
        const version = await this.#read(ref);
        this.observeRead(ref, version);
        return value;
      }
      if (reply.ok === false && "error" in reply && reply.error && typeof reply.error === "object"
        && "name" in reply.error && typeof reply.error.name === "string"
        && "message" in reply.error && typeof reply.error.message === "string") {
        throw remoteError(reply.error.name, reply.error.message, ref, actionName);
      }
    }
    throw new ActorRuntimeError("Invalid actor call reply");
  }

  // A same-actor call is a sub-transaction: its failure restores the state it started from.
  invokeLocalAction(_instance: object, _actionName: string, _args: unknown[], run: () => unknown): unknown {
    if (this.#root) return run();
    const saved = this.captureState();
    this.#depth += 1;
    const fail = (error: unknown): never => {
      this.#depth -= 1;
      restoreState(this.#record(), snapshotData(saved), (value) => this.#hydrate(value));
      throw error;
    };
    let result: unknown;
    try {
      result = run();
    } catch (error) {
      return fail(error);
    }
    if (result instanceof Promise) {
      return result.then((value: unknown) => {
        this.#depth -= 1;
        return value;
      }, fail);
    }
    this.#depth -= 1;
    return result;
  }

  runDetached(ref: ActorDescriptor, actionName: string, args: unknown[], schedule: ActorDetachedSchedule): void {
    resolveDueAt(schedule, Date.now());
    const [kind, value]: ["after" | "at", number] = "afterMs" in schedule
      ? ["after", schedule.afterMs]
      : ["at", schedule.dueAt];
    Deno.core.ops.op_k_actor_detach(ref.type, ref.id, actionName, Deno.core.serialize(args), kind, value);
  }

  readSnapshotValue(ref: ActorDescriptor, key: string): unknown {
    if (this.#isSelf(ref)) return Reflect.get(this.#instance, key);
    const snapshot = this.#snapshots.get(this.#cacheKey(ref));
    if (!snapshot) throw new ActorSnapshotUnavailableError(ref.id);
    this.observeRead(ref, snapshot.version, key);
    return deepFreeze(this.#hydrate(structuredClone(snapshot.data[key])));
  }

  // The top-level entry of an invocation: its result crosses the isolate boundary, so it must be clone-safe.
  async invoke(actionName: string, args: unknown[]): Promise<unknown> {
    const value = await this.#invokeLocal(actionName, args);
    if (this.#root) return value;
    try {
      assertCloneableResultPrototypes(
        value,
        (candidate) => this.#refs.has(candidate),
        (candidate) => isActorDescriptor(candidate, (type) => !!actorClassOf(type)),
      );
    } catch (cause) {
      throw new Actors.ActorResultSerializationError(this.#descriptor.id, actionName, cause);
    }
    return cloneOrThrow(value, (cause) => new Actors.ActorResultSerializationError(this.#descriptor.id, actionName, cause));
  }

  async #invokeLocal(actionName: string, args: unknown[]): Promise<unknown> {
    const method = metadataFor(this.#instance).actions.get(actionName);
    if (!method) throw new ActorRuntimeError(`Unknown actor action ${actionName}`);
    return this.run(() => this.#turn.run(this.#descriptor, () => method.apply(this.#instance, this.#hydrate(args))));
  }

  #isSelf(ref: ActorDescriptor): boolean {
    return ref.type === this.#descriptor.type && ref.id === this.#descriptor.id;
  }

  #commit(): void {
    if (this.#root) return;
    const data = this.#snapshotData();
    const version = Deno.core.ops.op_k_actor_commit(Deno.core.serialize(data));
    const next = this.#fields(data);
    const changed = [...new Set([...next.keys(), ...this.#committed.keys()])]
      .filter((key) => next.get(key) !== this.#committed.get(key));
    this.#committed = next;
    if (changed.length > 0) this.emitCommit({ actor: { ...this.#descriptor }, version, changed });
  }

  #snapshotData(): Record<string, unknown> {
    return createSnapshot(this.#record()).data;
  }

  #fields(data: Record<string, unknown>): Map<string, string> {
    return new Map(Object.entries(data).map(([key, value]) => [key, Array.from(Deno.core.serialize(value)).join(",")]));
  }

  #cacheKey(ref: ActorDescriptor): string {
    return JSON.stringify([ref.type, ref.id]);
  }

  async #read(ref: ActorDescriptor): Promise<number> {
    const bytes = await Deno.core.ops.op_k_actor_read(ref.type, ref.id);
    if (bytes.byteLength < 8) throw new ActorRuntimeError("Invalid actor snapshot header");
    const version = Number(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true));
    if (!Number.isSafeInteger(version)) throw new ActorRuntimeError("Actor snapshot version exceeds safe integer range");
    this.#snapshots.set(this.#cacheKey(ref), { version, data: snapshotData(bytes.subarray(8)) });
    return version;
  }

  #hydrate<Value>(value: Value): Value {
    return hydrateActorRefs(value, {
      isKnownRef: (candidate) => this.#refs.has(candidate),
      isDescriptor: (candidate): candidate is ActorDescriptor => isActorDescriptor(candidate, (type) => !!actorClassOf(type)),
      toRef: (descriptor) => this.#makeRef(descriptor),
    });
  }

  #makeRef<T extends Actor<unknown, unknown>>(descriptor: ActorDescriptor): ActorRef<T> {
    const ref = createActorRef<T>(descriptor, actorRefSurfaceFor(actorClassOrThrow(descriptor.type)));
    this.#refs.add(ref);
    return ref;
  }
}

export const KatsudouActorRuntime = KatsudouActorRuntimeImpl;
export type KatsudouActorRuntime = KatsudouActorRuntimeImpl;

export const describeActorTarget = (type: string, actionName: string): "actorType" | "action" | null => {
  const Type = actorClassOf(type);
  if (!Type) return "actorType";
  return metadataFor(Type).actions.has(actionName) ? null : "action";
};

/** Test mode only: forks the host storage into a copy and switches to it. */
export const storageFork = (): Promise<void> => Deno.core.ops.op_k_storage_fork();

/** Test mode only: drops the innermost storage fork and switches back to where it was forked from. */
export const storageDrop = (): Promise<void> => Deno.core.ops.op_k_storage_drop();

/** The runtime for a worker request: actor calls made through it run as the request's root transaction. */
export const createRootActorRuntime = (): KatsudouActorRuntime => new KatsudouActorRuntime("", "");

export const createActorRuntime = (type: string, id: string, snapshot?: Uint8Array, input?: Uint8Array): KatsudouActorRuntime => {
  const Type = actorClassOrThrow(type);
  if (actorTypeIdOrThrow(Type) !== type) throw new ActorRuntimeError(`Actor type mismatch for ${type}`);
  return new KatsudouActorRuntime(type, id, snapshot, input);
};

const snapshotData = (bytes: Uint8Array): Record<string, unknown> => {
  const value = Deno.core.deserialize(bytes);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ActorRuntimeError("Invalid actor snapshot");
  return Object.fromEntries(Object.entries(value));
};

const remoteError = (name: string, message: string, ref: ActorDescriptor, action: string): Error => {
  const constructors: Record<string, () => Error> = {
    ActorRuntimeError: () => new ActorRuntimeError(message),
    ActorReentrancyError: () => new Actors.ActorReentrancyError(ref.id),
    ActorKilledError: () => new Actors.ActorKilledError(ref.id),
    ActorNotFoundError: () => new Actors.ActorNotFoundError(ref.type, ref.id),
    ActorSnapshotUnavailableError: () => new ActorSnapshotUnavailableError(ref.id),
    ActorSelfRefUnavailableError: () => new Actors.ActorSelfRefUnavailableError(),
    ActorScheduleError: () => new Actors.ActorScheduleError(message),
    ActorContextUnavailableError: () => new ActorContextUnavailableError(message),
    ActorStateSerializationError: () => new Actors.ActorStateSerializationError(ref.id, undefined),
    ActorResultSerializationError: () => new Actors.ActorResultSerializationError(ref.id, action, undefined),
    NoActiveActorRuntimeError: () => new Actors.NoActiveActorRuntimeError(action),
    NoActiveTransactionError: () => new Actors.NoActiveTransactionError(action),
    ActorTransactionHookError: () => new Actors.ActorTransactionHookError("afterCommit", [], message),
  };
  const error = Object.hasOwn(constructors, name) ? constructors[name]() : new ActorRuntimeError(message);
  error.message = message;
  return error;
};
