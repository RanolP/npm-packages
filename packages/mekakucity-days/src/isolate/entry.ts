// Runs inside an actor isolate of the days host. useDays bundles it with the app's actors, so both share one copy
// of @mekakucity/actors; the host calls `globalThis.__days.handle` for every invoke line.
import "@mekakucity/actors/polyfill";
import * as Actors from "@mekakucity/actors";
import {
  Actor,
  ActorContextUnavailableError,
  ActorResultSerializationError,
  ActorRuntime,
  ActorRuntimeError,
  ActorSelfRefUnavailableError,
  ActorSnapshotUnavailableError,
  resolveDueAt,
  type ActorConstructor,
  type ActorContext,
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
  assertCloneableResultPrototypes,
  cloneOrThrow,
  createActorRef,
  createSnapshot,
  deepFreeze,
  hydrateActorRefs,
  isActorDescriptor,
  metadataFor,
  restoreState,
} from "@mekakucity/actors/runtime";
import { AsyncLocalStorage } from "node:async_hooks";
import { decode, encode, errorClassesOf, type Encoded } from "../codec.js";
import type { ActorView, CallReply, DoneLine, HostRequest, InvokeBody, InvokeLine, StateData } from "../protocol.js";

declare const Deno: { readonly core: { readonly ops: { op_days_request(body: string): Promise<string> } } };

const errorClasses = errorClassesOf(Actors);

const request = async (body: HostRequest): Promise<unknown> => {
  const reply = JSON.parse(await Deno.core.ops.op_days_request(JSON.stringify(encode(body))));
  if (reply.ok) return decode(reply.value, errorClasses);
  throw decode(reply.error, errorClasses);
};

const fieldsOf = (data: StateData): Map<string, string> =>
  new Map(Object.entries(data).map(([key, value]) => [key, JSON.stringify(encode(value))]));

/** The ActorRuntime of the one actor this isolate hosts. */
class IsolateActorRuntime extends ActorRuntime {
  readonly #self: ActorDescriptor;
  readonly #instance: Actor<unknown, unknown>;
  readonly #refs = new WeakSet<object>();
  readonly #snapshots = new Map<string, { version: number; data: StateData }>();
  readonly #turn = new AsyncLocalStorage<true>();
  /** Per-field encodings of the last committed state, to tell whether a commit changes anything. */
  #committed: Map<string, string>;

  constructor(type: string, id: string, input: unknown, snapshot: StateData | null) {
    super();
    this.#self = { type, id };
    const Type = actorClassOrThrow(type);
    if (actorTypeIdOrThrow(Type) !== type) throw new ActorRuntimeError(`Actor type mismatch for ${type}`);
    this.#instance = this.withActiveRuntime(() => new Type(this.#hydrate(input)));
    if (snapshot) restoreState(this.#record(), snapshot, (value) => this.#hydrate(value));
    this.#committed = fieldsOf(this.state());
  }

  state(): StateData {
    return createSnapshot(this.#record()).data as StateData;
  }

  /** The top-level action of an invoke. A failure restores the state the action started from. */
  async invoke(actionName: string, args: readonly unknown[]): Promise<unknown> {
    const entry = this.state();
    try {
      const value = await this.#runAction(actionName, args);
      const result = this.#cloneResult(actionName, value);
      await this.#commit();
      return result;
    } catch (error) {
      restoreState(this.#record(), entry, (value) => this.#hydrate(value));
      // Persists the restored state only if the action committed before a call out.
      await this.#commit();
      throw error;
    }
  }

  run<Result>(work: () => Result | Promise<Result>): Promise<Awaited<Result>> {
    return Promise.resolve(this.withActiveRuntime(work));
  }

  async spawn<T extends Actor<unknown, unknown>>(Type: ActorConstructor<T>, input: ActorInput<T>, key?: string): Promise<ActorRef<T>> {
    await this.#commit();
    const type = actorTypeIdOrThrow(Type);
    const view = await request({ op: "spawn", type, input, key: key ?? null }) as ActorView;
    return this.#remember<T>({ type, id: view.id }, view);
  }

  async resolve<T extends Actor<unknown, unknown>>(Type: ActorConstructor<T>, key: string): Promise<ActorRef<T> | null> {
    await this.#commit();
    const type = actorTypeIdOrThrow(Type);
    const view = await request({ op: "resolve", type, key }) as ActorView | null;
    return view && this.#remember<T>({ type, id: view.id }, view);
  }

  async refreshValues<T extends Actor<unknown, unknown>>(ref: ActorRef<T> | ActorDescriptor): Promise<ActorRef<T>> {
    await this.#commit();
    const target = { type: ref.type, id: ref.id };
    const view = await request({ op: "read", target }) as ActorView;
    this.observeRead(target, view.version);
    return this.#remember<T>(target, view);
  }

  selfDescriptorOf(instance: object): ActorDescriptor {
    if (instance !== this.#instance) throw new ActorSelfRefUnavailableError();
    return this.#self;
  }

  actorContextOf(instance: object): ActorContext {
    if (instance !== this.#instance || !this.#turn.getStore()) throw new ActorContextUnavailableError();
    throw new ActorContextUnavailableError("days has no ActorContextProvider");
  }

  async invokeRefAction(ref: ActorDescriptor, actionName: string, args: unknown[]): Promise<unknown> {
    if (this.#isSelf(ref)) {
      return this.invokeLocalAction(this.#instance, actionName, args, () => this.#method(actionName).apply(this.#instance, this.#hydrate(args)));
    }
    await this.#commit();
    const target = { type: ref.type, id: ref.id };
    const reply = await request({ op: "call", target, action: actionName, args: this.#cloneArgs(args) }) as CallReply;
    this.#snapshots.set(this.#key(target), { version: reply.version, data: reply.snapshot });
    this.observeRead(target, reply.version);
    return this.#hydrate(reply.value);
  }

  // A same-actor call is a sub-transaction: its failure restores the state it started from.
  invokeLocalAction(_instance: object, _actionName: string, _args: unknown[], run: () => unknown): unknown {
    const saved = this.state();
    const fail = (error: unknown): never => {
      restoreState(this.#record(), saved, (value) => this.#hydrate(value));
      throw error;
    };
    let result: unknown;
    try {
      result = run();
    } catch (error) {
      return fail(error);
    }
    return result instanceof Promise ? result.catch(fail) : result;
  }

  runDetached(ref: ActorDescriptor, actionName: string, args: unknown[], schedule: ActorDetachedSchedule): void {
    resolveDueAt(schedule, Date.now());
    const body: HostRequest = {
      op: "detach",
      target: { type: ref.type, id: ref.id },
      action: actionName,
      args: cloneOrThrow(args, (cause) => new ActorRuntimeError("runDetached() arguments must be structuredClone-serializable", { cause })),
      schedule,
    };
    // The host keeps request order, so the test process records the message before this action's done line.
    request(body).catch((error) => console.error("days: could not queue a detached message", error));
  }

  readSnapshotValue(ref: ActorDescriptor, key: string): unknown {
    if (this.#isSelf(ref)) return Reflect.get(this.#instance, key);
    const snapshot = this.#snapshots.get(this.#key(ref));
    if (!snapshot) throw new ActorSnapshotUnavailableError(ref.id);
    this.observeRead(ref, snapshot.version, key);
    return deepFreeze(this.#hydrate(structuredClone(snapshot.data[key])));
  }

  #runAction(actionName: string, args: readonly unknown[]): Promise<unknown> {
    const method = this.#method(actionName);
    return this.run(() => this.#turn.run(true, () => method.apply(this.#instance, this.#hydrate([...args]))));
  }

  #method(actionName: string): (...args: unknown[]) => unknown {
    const method = metadataFor(this.#instance).actions.get(actionName);
    if (!method) throw new ActorRuntimeError(`Unknown actor action ${actionName}`);
    return method as (...args: unknown[]) => unknown;
  }

  #cloneResult(actionName: string, value: unknown): unknown {
    try {
      assertCloneableResultPrototypes(value, (candidate) => this.#refs.has(candidate), (candidate) => this.#isDescriptor(candidate));
    } catch (cause) {
      throw new ActorResultSerializationError(this.#self.id, actionName, cause);
    }
    return cloneOrThrow(value, (cause) => new ActorResultSerializationError(this.#self.id, actionName, cause));
  }

  #cloneArgs(args: unknown[]): unknown[] {
    return cloneOrThrow(args, (cause) => new ActorRuntimeError("Actor action arguments must be structuredClone-serializable", { cause }));
  }

  /** Persists the current state if it changed since the last commit, and reports the new version. */
  async #commit(): Promise<void> {
    const data = this.state();
    const next = fieldsOf(data);
    const changed = [...new Set([...next.keys(), ...this.#committed.keys()])]
      .filter((key) => next.get(key) !== this.#committed.get(key));
    if (changed.length === 0) return;
    const version = await request({ op: "commit", state: data }) as number;
    this.#committed = next;
    this.emitCommit({ actor: { ...this.#self }, version, changed });
  }

  #record() {
    return { id: this.#self.id, instance: this.#instance, snapshot: {} };
  }

  #isSelf(ref: ActorDescriptor): boolean {
    return ref.type === this.#self.type && ref.id === this.#self.id;
  }

  #isDescriptor(candidate: unknown): candidate is ActorDescriptor {
    return isActorDescriptor(candidate, (type) => !!actorClassOf(type));
  }

  #key(ref: ActorDescriptor): string {
    return `${ref.type}\0${ref.id}`;
  }

  #remember<T extends Actor<unknown, unknown>>(ref: ActorDescriptor, view: ActorView): ActorRef<T> {
    this.#snapshots.set(this.#key(ref), { version: view.version, data: view.snapshot });
    return this.#makeRef<T>(ref);
  }

  #hydrate<Value>(value: Value): Value {
    return hydrateActorRefs(value, {
      isKnownRef: (candidate) => this.#refs.has(candidate),
      isDescriptor: (candidate): candidate is ActorDescriptor => this.#isDescriptor(candidate),
      toRef: (descriptor) => this.#makeRef(descriptor),
    });
  }

  #makeRef<T extends Actor<unknown, unknown>>(descriptor: ActorDescriptor): ActorRef<T> {
    const ref = createActorRef<T>({ type: descriptor.type, id: descriptor.id }, actorRefSurfaceFor(actorClassOrThrow(descriptor.type)));
    this.#refs.add(ref);
    return ref;
  }
}

let runtime: IsolateActorRuntime | undefined;

const run = async (actor: string, body: InvokeBody): Promise<unknown> => {
  if (body.init) runtime = new IsolateActorRuntime(body.type, actor, body.init.input, body.init.snapshot);
  if (!runtime) throw new ActorRuntimeError(`Actor ${actor} is not loaded in its isolate`);
  return body.action === undefined ? runtime.state() : runtime.invoke(body.action, body.args ?? []);
};

const handle = async (text: string): Promise<string> => {
  const line = JSON.parse(text) as InvokeLine;
  let done: DoneLine;
  try {
    const value = await run(line.actor, decode(line.body, errorClasses) as InvokeBody);
    done = { t: "done", id: line.id, ok: true, value: encode(value) };
  } catch (error) {
    let encoded: Encoded;
    try {
      encoded = encode(error);
    } catch {
      encoded = encode(new ActorRuntimeError(String(error)));
    }
    done = { t: "done", id: line.id, ok: false, error: encoded };
  }
  return JSON.stringify(done);
};

Object.defineProperty(globalThis, "__days", { value: Object.freeze({ handle }) });
