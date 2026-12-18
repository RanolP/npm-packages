// Runs inside an actor isolate of the days host. useDays bundles it with the app's actors, so both share one copy
// of @mekakucity/actors; the host calls `globalThis.__days.handle` for every invoke line.
import "@mekakucity/actors/polyfill";
import * as Actors from "@mekakucity/actors";
import {
  Actor,
  ActorContextUnavailableError,
  ActorReentrancyError,
  ActorResultSerializationError,
  ActorRuntime,
  ActorRuntimeError,
  ActorSelfRefUnavailableError,
  ActorSnapshotUnavailableError,
  ActorStateSerializationError,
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
  ActorInvocationContext,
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
  isTimer,
  metadataFor,
  readState,
  restoreState,
  retryTimer,
  type AnyTimer,
} from "@mekakucity/actors/runtime";
import { AsyncLocalStorage } from "node:async_hooks";
import { decode, encode, errorClassesOf, type Encoded } from "../codec.js";
import type { ActorView, CallReply, DoneLine, HostRequest, InvokeBody, InvokeLine, StateData, TraceContext } from "../protocol.js";

declare const Deno: { readonly core: { readonly ops: { op_actor_request(body: string): Promise<string> } } };
/** The isolate's spans, from host/app/globals.js. */
const trace = (): { run<Result>(context: TraceContext, callback: () => Result): Result } =>
  (globalThis as unknown as { __daysApp: { trace: ReturnType<typeof trace> } }).__daysApp.trace;

const errorClasses = errorClassesOf(Actors);

const request = async (body: HostRequest): Promise<unknown> => {
  const reply = JSON.parse(await Deno.core.ops.op_actor_request(JSON.stringify(encode(body))));
  if (reply.ok) return decode(reply.value, errorClasses);
  throw decode(reply.error, errorClasses);
};

/** The provider `useDays({ context })` bundled in, if any. */
const contextProvider = (): ActorContextProvider | undefined => {
  const context = (globalThis as { __daysContext?: { module: string; export: string; provider?: Partial<ActorContextProvider> } }).__daysContext;
  if (!context) return undefined;
  if (typeof context.provider?.build !== "function") {
    throw new ActorRuntimeError(`${context.module} has no ActorContextProvider export "${context.export}"`);
  }
  return context.provider as ActorContextProvider;
};


/** The ActorRuntime of the one actor this isolate hosts. */
class IsolateActorRuntime extends ActorRuntime {
  readonly #self: ActorDescriptor;
  readonly #instance: Actor<unknown, unknown>;
  readonly #refs = new WeakSet<object>();
  readonly #snapshots = new Map<string, { version: number; data: StateData }>();
  readonly #provider = contextProvider();
  /** The invocation whose code is running, for `this.ctx`. */
  readonly #turn = new AsyncLocalStorage<ActorInvocationContext>();
  /** Invocations of the running action that have not settled, its top-level one first. */
  readonly #open = new Set<ActorInvocationContext>();
  /**
   * The state values of the last commit. State values are frozen and change by assignment only, so a field
   * changed exactly when its value is no longer the same object.
   */
  #committed: StateData;
  #version: number;
  /** Fields the running action has committed. */
  #changed = new Set<string>();
  /** Whether the running action sent a detached message: its last commit must carry it even with no changes. */
  #sent = false;
  /** Timers the running action made; each must end up in a top-level `@state` field. */
  #made = new Set<AnyTimer>();
  /** The running action is journaled: its last commit always goes out, with its result. */
  #journaled = false;

  constructor(type: string, id: string, input: unknown, snapshot: StateData | null, version: number) {
    super();
    this.#self = { type, id };
    this.#version = version;
    const Type = actorClassOrThrow(type);
    if (actorTypeIdOrThrow(Type) !== type) throw new ActorRuntimeError(`Actor type mismatch for ${type}`);
    this.#instance = this.withActiveRuntime(() => new Type(this.#hydrate(input)));
    if (snapshot) restoreState(this.#record(), snapshot, (value) => this.#hydrate(value));
    this.#committed = this.#values();
  }

  state(): StateData {
    return createSnapshot(this.#record()).data as StateData;
  }

  /**
   * The top-level action of an invoke. A failure restores the state the action started from. Its transaction
   * hooks run once it settled: afterCommit after the final commit, onRollback after the restore.
   */
  async invoke(
    actionName: string, args: readonly unknown[], carried: unknown, origin: ActorDescriptor | undefined, timer?: string,
    journaled = false,
  ): Promise<unknown> {
    this.#journaled = journaled;
    const entry = this.#values();
    const fired = timer === undefined ? undefined : entry[timer];
    if (timer !== undefined && !isTimer(fired)) throw new ActorRuntimeError(`Actor ${this.#self.id} has no timer in ${timer}`);
    const invocation = new ActorInvocationContext(carried, this.#provider, this.#self, origin);
    this.#open.add(invocation);
    this.#changed = new Set();
    this.#sent = false;
    this.#made = new Set();
    let result: unknown;
    try {
      const value = await this.#runAction(invocation, actionName, args);
      result = this.#cloneResult(actionName, value);
      const stored = new Set(Object.values(this.#values()));
      if ([...this.#made].some((made) => !stored.has(made))) {
        throw new ActorRuntimeError(`Actor ${this.#self.id} made a timer in ${actionName} and did not store it in a top-level @state field`);
      }
      // A timer's run ends it, unless the action stored another timer in its field.
      if (timer !== undefined && this.#values()[timer] === fired) restoreState(this.#record(), { [timer]: null }, (value) => value);
      await this.#commit("return", result);
    } catch (error) {
      this.#open.delete(invocation);
      restoreState(this.#record(), entry, (value) => value);
      if (timer !== undefined) {
        // A failed run stays in its field, due again after a backoff, until its retries are used up.
        const next = retryTimer(fired as AnyTimer, Date.now());
        if (!next) console.error(`days: timer ${timer} of actor ${this.#self.id} failed after its last retry`, error);
        restoreState(this.#record(), { [timer]: next }, (value) => value);
      }
      // Persists the restored state only if the action committed before a call out.
      await this.#commit("throw");
      await this.run(() => invocation.afterRollback(error));
      throw error;
    }
    this.#open.delete(invocation);
    await this.run(() => invocation.afterCommit(this.#version, [...this.#changed]));
    return result;
  }

  run<Result>(work: () => Result | Promise<Result>): Promise<Awaited<Result>> {
    return Promise.resolve(this.withActiveRuntime(work));
  }

  async spawn<T extends Actor<unknown, unknown>>(Type: ActorConstructor<T>, input: ActorInput<T>, key?: string): Promise<ActorRef<T>> {
    await this.#commitSegment();
    const type = actorTypeIdOrThrow(Type);
    const view = await request({ op: "spawn", type, input, key: key ?? null }) as ActorView;
    return this.#remember<T>({ type, id: view.id }, view);
  }

  async resolve<T extends Actor<unknown, unknown>>(Type: ActorConstructor<T>, key: string): Promise<ActorRef<T> | null> {
    await this.#commitSegment();
    const type = actorTypeIdOrThrow(Type);
    const view = await request({ op: "resolve", type, key }) as ActorView | null;
    return view && this.#remember<T>({ type, id: view.id }, view);
  }

  async refreshValues<T extends Actor<unknown, unknown>>(ref: ActorRef<T> | ActorDescriptor): Promise<ActorRef<T>> {
    await this.#commitSegment();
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
    const invocation = this.#turn.getStore();
    if (instance !== this.#instance || !invocation) throw new ActorContextUnavailableError();
    return invocation.get();
  }

  async invokeRefAction(ref: ActorDescriptor, actionName: string, args: unknown[], idempotency?: ActorIdempotency): Promise<unknown> {
    if (this.#isSelf(ref)) {
      // The key would have to go with this action's own last commit, which a nested call cannot know.
      if (idempotency) throw new ActorReentrancyError(ref.id);
      return this.invokeLocalAction(this.#instance, actionName, args, () => this.#method(actionName).apply(this.#instance, this.#hydrate(args)));
    }
    await this.#commitSegment();
    const target = { type: ref.type, id: ref.id };
    const call: HostRequest = { op: "call", target, action: actionName, args: this.#cloneArgs(args), ...(idempotency ? { idempotency } : {}) };
    const reply = await request(call) as CallReply;
    this.#snapshots.set(this.#key(target), { version: reply.version, data: reply.snapshot });
    this.observeRead(target, reply.version);
    return this.#hydrate(reply.value);
  }

  override invokeRefActionIdempotently(ref: ActorDescriptor, actionName: string, args: unknown[], idempotency: ActorIdempotency): Promise<unknown> {
    return this.invokeRefAction(ref, actionName, args, idempotency);
  }

  /**
   * A same-actor call is a sub-transaction: its failure restores the state it started from. With a context
   * provider it gets its own invocation: its onRollback hooks run when it fails, and its other hooks join the
   * caller's when it succeeds.
   */
  invokeLocalAction(_instance: object, _actionName: string, _args: unknown[], run: () => unknown): unknown {
    const saved = this.#values();
    const parent = this.#turn.getStore();
    const child = this.#provider && parent && new ActorInvocationContext(parent.carried, this.#provider, this.#self, parent.origin);
    if (child) this.#open.add(child);
    const fail = (error: unknown): never | Promise<never> => {
      restoreState(this.#record(), saved, (value) => value);
      if (!child) throw error;
      this.#open.delete(child);
      return child.afterRollback(error).then(() => { throw error; });
    };
    const succeed = (value: unknown): unknown => {
      if (child) {
        this.#open.delete(child);
        child.mergeHooksInto(parent!);
      }
      return value;
    };
    let result: unknown;
    try {
      result = child ? this.#turn.run(child, run) : run();
    } catch (error) {
      return fail(error);
    }
    return result instanceof Promise ? result.then(succeed, fail) : succeed(result);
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
    // The host keeps request order, so the test process records the message before the commit that follows.
    this.#sent = true;
    request(body).catch((error) => console.error("days: could not queue a detached message", error));
  }

  override trackTimer(instance: object, timer: AnyTimer): void {
    if (instance === this.#instance) this.#made.add(timer);
  }

  readSnapshotValue(ref: ActorDescriptor, key: string): unknown {
    if (this.#isSelf(ref)) return Reflect.get(this.#instance, key);
    const snapshot = this.#snapshots.get(this.#key(ref));
    if (!snapshot) throw new ActorSnapshotUnavailableError(ref.id);
    this.observeRead(ref, snapshot.version, key);
    return deepFreeze(this.#hydrate(structuredClone(snapshot.data[key])));
  }

  #runAction(invocation: ActorInvocationContext, actionName: string, args: readonly unknown[]): Promise<unknown> {
    const method = this.#method(actionName);
    return this.run(() => this.#turn.run(invocation, () => method.apply(this.#instance, this.#hydrate([...args]))));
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

  /**
   * Persists the fields that changed since the last commit, and reports the new version. The action's last
   * commit (`end`) is also where the test process stores or drops the detached messages the action sent.
   */
  async #commit(end?: "return" | "throw", result?: unknown): Promise<void> {
    const next = this.#values();
    const changed = Object.keys(next).filter((key) => next[key] !== this.#committed[key]);
    if (changed.length === 0 && !(end === "return" && this.#sent) && !(end && this.#journaled)) return;
    const fields = cloneOrThrow(
      Object.fromEntries(changed.map((key) => [key, next[key]])),
      (cause) => new ActorStateSerializationError(this.#self.id, cause),
    );
    const version = await request(
      end
        ? { op: "commit", changed: fields, end, ...(this.#journaled && end === "return" ? { result } : {}) }
        : { op: "commit", changed: fields },
    ) as number;
    this.#committed = next;
    this.#version = version;
    if (changed.length === 0) return;
    for (const key of changed) this.#changed.add(key);
    this.emitCommit({ actor: { ...this.#self }, version, changed });
  }

  /** The commit before a call out: hooks the open invocations registered so far run once it is done. */
  async #commitSegment(): Promise<void> {
    await this.#commit();
    await ActorInvocationContext.afterSegmentCommit([...this.#open], this.#version, [...this.#changed]);
  }

  /** The current state values, uncloned. */
  #values(): StateData {
    return readState(this.#record());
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
  if (body.init) runtime = new IsolateActorRuntime(body.type, actor, body.init.input, body.init.snapshot, body.init.version);
  // A fresh isolate, after the actor's last one went over its limits: the runtime loads the actor again.
  if (!runtime) throw Object.assign(new ActorRuntimeError(`Actor ${actor} is not loaded in its isolate`), { isolateLost: "unstarted" });
  if (body.action === undefined) return runtime.state();
  const { action, args = [], carried, origin, timer, journaled } = body;
  const invoke = () => runtime!.invoke(action, args, carried, origin, timer, journaled === true);
  // Its console lines and fetch calls go under the action's span.
  return body.trace ? trace().run(body.trace, invoke) : invoke();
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
