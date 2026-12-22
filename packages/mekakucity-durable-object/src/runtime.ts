import { AsyncLocalStorage } from "node:async_hooks";
import {
  ActorKilledError,
  ActorContextUnavailableError,
  ActorReentrancyError,
  ActorResultSerializationError,
  ActorRuntime,
  ActorRuntimeError,
  ActorSelfRefUnavailableError,
  ActorSnapshotUnavailableError,
  NoActiveTransactionError,
  type Actor,
  type ActorCallChanges,
  type ActorContext,
  type ActorContextProvider,
  type ActorCommitInfo,
  type ActorConstructor,
  type ActorDescriptor,
  type ActorDetachedSchedule,
  type ActorIdempotency,
  type ActorInput,
  type ActorRef,
} from "@mekakucity/actors";
import {
  NAMED_ROOT,
  ActorInvocationContext,
  actorRefSurfaceFor,
  assertCloneableResultPrototypes,
  cloneOrThrow,
  collectActorRefIds,
  createActorRef,
  deepFreeze,
  frameHolder,
  hydrateActorRefs,
  isActorDescriptor,
  messageHolder,
  messageReleaseOps,
  metadataFor,
  recordTxHold,
  txHolder,
  txReleaseOps,
  resolveActorMessage,
  type TxHold,
  type HolderOp,
  type AnyTimer,
} from "@mekakucity/actors/runtime";
import { unwrap } from "./errors.js";
import type { ActorHost } from "./host.js";
import { groupOps } from "./outbox.js";
import {
  stubOf,
  type ActorHostRpc,
  type ActorView,
  type CallContext,
  type DueOutboxMessage,
  type PendingOutboxMessage,
} from "./protocol.js";
import { isKnownType, lookupType, typeNameOf } from "./registry.js";
import { snapshots } from "./snapshots.js";

export type StateData = Record<string, unknown>;

/** A root transaction as seen by one runtime: the caller's own root (`local`) or a proxy for a remote caller's root. */
export interface RootTransaction {
  readonly id: string;
  readonly local: boolean;
  /** This runtime's tx holder for the root: one per call into the actor, so its holds are its own to release. */
  readonly holder: string;
  /** (target, holder) holds this root owns, released when it ends; a proxy root hands them back to its caller. */
  readonly owned: Map<string, TxHold>;
  /** Detached messages and their holds queued outside any action frame (client-side roots only). */
  readonly outbox: PendingOutboxMessage[];
  readonly holds: HolderOp[];
}

/** One action segment on the actor hosted by this runtime's Durable Object. */
export interface ActionFrame {
  readonly id: string;
  readonly root: RootTransaction;
  readonly parent?: ActionFrame;
  readonly chain: Set<string>;
  readonly invocation: ActorInvocationContext;
  readonly startVersion: number;
  readonly initialState: StateData;
  readonly spawnedIds: Set<string>;
  readonly outbox: PendingOutboxMessage[];
  readonly pendingOps: HolderOp[];
  readonly changed: Set<string>;
  /** Shared by the top frame and its same-actor nested frames; `frames` lists the open ones in creation order, so the top frame is always first. */
  readonly segment: {
    actorId: string;
    baseline: StateData;
    readonly frames: Set<ActionFrame>;
    /** Timers the top action and its same-actor nested actions made; each must end up in a top-level field. */
    readonly made: Set<AnyTimer>;
  };
}

interface Execution {
  readonly root: RootTransaction;
  readonly frame?: ActionFrame;
  readonly chain: Set<string>;
  readonly carried: unknown;
}

/** What a runtime living inside an ActorHost needs from that host. */
export interface LocalActor {
  readonly id: string;
  readonly type: string;
  readonly instance: object;
  commitSegment(frame: ActionFrame, preserveDroppedRefs: boolean): Promise<void>;
  invokeNested(parent: ActionFrame, actionName: string, run: () => unknown): Promise<unknown>;
}

export interface DurableObjectActorRuntimeOptions {
  /** Separates named-actor keys; runtimes that share a scope share named actors. Types (@actor ids) are worker-wide. */
  readonly scope?: string;
  readonly contextProvider?: ActorContextProvider;
}

export class RuntimeCore {
  readonly execution = new AsyncLocalStorage<Execution>();
  readonly #refs = new WeakSet<object>();
  local: LocalActor | undefined;

  constructor(
    readonly binding: DurableObjectNamespace<ActorHost>,
    readonly scope: string,
    readonly enter: <T>(work: () => T) => T,
    readonly commit: (info: ActorCommitInfo) => void,
    readonly contextProvider?: ActorContextProvider,
  ) {}

  stub(id: string): ActorHostRpc {
    return stubOf(this.binding, id);
  }

  trackTimer(instance: object, timer: AnyTimer): void {
    const frame = this.execution.getStore()?.frame;
    if (frame && this.local?.instance === instance) frame.segment.made.add(timer);
  }

  current(operation: string): Execution {
    const context = this.execution.getStore();
    if (!context) throw new NoActiveTransactionError(operation);
    return context;
  }

  newRoot(local: boolean, id: string = `transaction_${crypto.randomUUID()}`, callId = "root"): RootTransaction {
    return { id, local, holder: txHolder(id, callId), owned: new Map(), outbox: [], holds: [] };
  }

  callContext(
    context: Execution,
    callId: string,
    carried: unknown,
    origin?: ActorDescriptor,
  ): CallContext {
    return {
      rootId: context.root.id,
      callId,
      chain: [...context.chain],
      parentFrameId: context.frame?.id,
      carried,
      origin,
    };
  }

  // ---- refs and snapshots ------------------------------------------------

  isDescriptor = (candidate: unknown): candidate is ActorDescriptor =>
    isActorDescriptor(candidate, isKnownType);

  /** #refs holds only what makeRef built, so a ref passed back as ActorRef<T> | ActorDescriptor is that ActorRef<T>. */
  #isOwnRef<T extends Actor<unknown, unknown>>(ref: ActorRef<T> | ActorDescriptor): ref is ActorRef<T> {
    return this.#refs.has(ref);
  }

  makeRef<T extends Actor<unknown, unknown>>(type: string, id: string): ActorRef<T> {
    const ref = createActorRef<T>({ type, id }, actorRefSurfaceFor(lookupType(type).Type));
    this.#refs.add(ref);
    snapshots.track(ref, id);
    return ref;
  }

  hydrate<T>(value: T): T {
    return hydrateActorRefs(value, {
      isKnownRef: (candidate) => this.#refs.has(candidate),
      isDescriptor: this.isDescriptor,
      toRef: (descriptor) => this.makeRef(descriptor.type, descriptor.id),
    });
  }

  collectRefs(value: unknown, ids?: Set<string>): Set<string> {
    return collectActorRefIds(value, this.isDescriptor, ids);
  }

  cloneResult<Value>(actorId: string, actionName: string, value: Value): Value {
    try {
      assertCloneableResultPrototypes(value, (candidate) => this.#refs.has(candidate), this.isDescriptor);
    } catch (cause) {
      throw new ActorResultSerializationError(actorId, actionName, cause);
    }
    return cloneOrThrow(value, (cause) => new ActorResultSerializationError(actorId, actionName, cause));
  }

  cacheView(view: ActorView): void {
    snapshots.install(view.id, view.version, view.snapshot);
  }

  // ---- holder ops sent by a client-side root -------------------------------

  async deliverOps(ops: readonly HolderOp[]): Promise<void> {
    for (const row of groupOps(ops)) {
      if (row.kind === "ops") await this.stub(row.target).applyHolderOps([...row.ops]);
    }
  }

  async deliverMessage(message: DueOutboxMessage): Promise<void> {
    const ack = await this.stub(message.target.id).deliverMessage(message);
    if (ack === "dead") {
      await this.deliverOps(messageReleaseOps(message, { exceptTarget: true }));
    }
  }

  /** Resolves only once the root's own holder ops (and the collections they cascade into) were delivered. */
  async finishRoot(root: RootTransaction, succeeded: boolean): Promise<void> {
    if (succeeded) {
      await this.deliverOps(root.holds.splice(0));
      const committedAt = Date.now();
      for (const message of root.outbox.splice(0)) {
        await this.deliverMessage(resolveActorMessage(message, committedAt));
      }
    } else {
      // Their holds were never sent, so there is nothing to release.
      root.holds.length = 0;
      root.outbox.length = 0;
    }
    await this.deliverOps(txReleaseOps(root.owned.values()));
  }

  // ---- ActorRuntime members --------------------------------------------------

  async run<Result>(work: () => Result | Promise<Result>): Promise<Awaited<Result>> {
    if (this.execution.getStore()) return await work();
    const root = this.newRoot(true);
    let result: Awaited<Result>;
    try {
      result = await this.execution.run({ root, chain: new Set(), carried: undefined }, async () => await work());
    } catch (error) {
      await this.finishRoot(root, false);
      throw error;
    }
    await this.finishRoot(root, true);
    return result;
  }

  async #commitParent(context: Execution): Promise<void> {
    if (context.frame && this.local) await this.local.commitSegment(context.frame, true);
  }

  async create<T extends Actor<unknown, unknown>>(
    Type: ActorConstructor<T>,
    input: ActorInput<T>,
    nameKey?: string,
  ): Promise<ActorRef<T>> {
    const named = nameKey !== undefined;
    const context = this.current(named ? "Actor.ofNamed(...).orSpawn" : "Actor.spawn");
    const type = typeNameOf(Type);
    const id = named ? this.namedId(type, nameKey) : this.binding.newUniqueId().toString();
    const holder = named
      ? NAMED_ROOT
      : context.frame ? frameHolder(context.frame.id) : txHolder(context.root.id, crypto.randomUUID());
    const view = unwrap(await this.stub(id).create({
      scope: this.scope,
      type,
      input: cloneOrThrow(input, (cause) => new ActorRuntimeError("Actor input must be structuredClone-serializable", { cause })),
      named,
      holders: [holder],
    }));
    if (!named && context.frame) context.frame.spawnedIds.add(id);
    else if (!named) recordTxHold(context.root.owned, id, holder);
    this.cacheView(view);
    return this.makeRef<T>(type, id);
  }

  namedId(type: string, key: string): string {
    return this.binding.idFromName(`${this.scope}\0${type}\0${key}`).toString();
  }

  async spawn<T extends Actor<unknown, unknown>>(
    Type: ActorConstructor<T>,
    input: ActorInput<T>,
    key?: string,
  ): Promise<ActorRef<T>> {
    await this.#commitParent(this.current(key === undefined ? "Actor.spawn" : "Actor.ofNamed(...).orSpawn"));
    return this.create(Type, input, key);
  }

  async resolve<T extends Actor<unknown, unknown>>(
    Type: ActorConstructor<T>,
    key: string,
  ): Promise<ActorRef<T> | null> {
    await this.#commitParent(this.current("Actor.ofNamed(...).orNull"));
    const type = typeNameOf(Type);
    const id = this.namedId(type, key);
    const view = unwrap(await this.stub(id).view());
    if (!view) return null;
    this.cacheView(view);
    return this.makeRef<T>(type, id);
  }

  async refreshValues<T extends Actor<unknown, unknown>>(
    ref: ActorRef<T> | ActorDescriptor,
  ): Promise<{ ref: ActorRef<T>; version: number }> {
    await this.#commitParent(this.current("Actor.refreshValues"));
    const normalized = this.#isOwnRef(ref) ? ref : this.makeRef<T>(ref.type, ref.id);
    const view = unwrap(await this.stub(ref.id).view());
    if (!view) throw new ActorKilledError(ref.id);
    this.cacheView(view);
    return { ref: normalized, version: view.version };
  }

  selfDescriptorOf(instance: object): ActorDescriptor {
    if (!this.local || this.local.instance !== instance) throw new ActorSelfRefUnavailableError();
    return { type: this.local.type, id: this.local.id };
  }

  actorContextOf(instance: object): ActorContext {
    const context = this.current("Read Actor.ctx");
    if (!context.frame || !this.local || this.local.instance !== instance) {
      throw new ActorContextUnavailableError();
    }
    return context.frame.invocation.get();
  }

  async invokeRefAction(
    ref: ActorDescriptor,
    actionName: string,
    args: unknown[],
    idempotency?: ActorIdempotency,
  ): Promise<{ value: unknown; version: number; changes?: ActorCallChanges }> {
    const context = this.current(`Call actor action ${actionName}`);
    const { frame } = context;
    if (frame && this.local?.id === ref.id) {
      // The key would have to go with this action's own last commit, which a nested call cannot know.
      if (idempotency) throw new ActorReentrancyError(ref.id);
      const instance = this.local.instance;
      const method = metadataFor(instance).actions.get(actionName);
      if (!method) throw new ActorRuntimeError(`Unknown actor action ${actionName}`);
      const hydratedArgs = this.hydrate(args);
      const value = await this.local.invokeNested(frame, actionName, () => method.apply(instance, hydratedArgs));
      return { value, version: frame.startVersion };
    }
    if (context.chain.has(ref.id)) throw new ActorReentrancyError(ref.id);
    await this.#commitParent(context);
    const carried = frame
      ? context.carried
      : this.contextProvider
        ? cloneOrThrow(
          this.contextProvider.carry(),
          (cause) => new ActorRuntimeError(
            "Actor context carried value must be structuredClone-serializable",
            { cause },
          ),
        )
        : undefined;
    const origin = frame?.invocation.origin;
    const reply = unwrap(await this.stub(ref.id).invoke({
      action: actionName,
      args: structuredClone(args),
      context: this.callContext(context, crypto.randomUUID(), carried, origin),
      ...(idempotency ? { idempotency } : {}),
    }));
    for (const { target, holder } of reply.owned) recordTxHold(context.root.owned, target, holder);
    if (frame) for (const id of reply.spawnedIds) frame.spawnedIds.add(id);
    this.cacheView(reply);
    return {
      value: this.hydrate(reply.value),
      version: reply.version,
      ...(reply.changes ? { changes: reply.changes } : {}),
    };
  }

  invokeLocalAction(instance: object, actionName: string, _args: unknown[], run: () => unknown): unknown {
    const context = this.current(`Call action ${actionName}`);
    if (!context.frame || !this.local || this.local.instance !== instance) {
      throw new NoActiveTransactionError(`Call action ${actionName} outside its owning actor`);
    }
    return this.local.invokeNested(context.frame, actionName, run);
  }

  runDetached(ref: ActorDescriptor, actionName: string, args: unknown[], schedule: ActorDetachedSchedule): void {
    const context = this.current(`Queue detached action ${actionName}`);
    const id = `message_${crypto.randomUUID()}`;
    const clonedArgs = cloneOrThrow(
      args,
      (cause) => new ActorRuntimeError("runDetached() arguments must be structuredClone-serializable", { cause }),
    );
    const heldIds = new Set<string>([ref.id, ...this.collectRefs(clonedArgs)]);
    const message: PendingOutboxMessage = {
      id,
      target: { type: ref.type, id: ref.id },
      action: actionName,
      args: clonedArgs,
      heldIds: [...heldIds],
      schedule,
    };
    const holds = message.heldIds.map((target): HolderOp => ({ kind: "hold", target, holder: messageHolder(id) }));
    // Message holds ride with the sender's next segment commit, so a rolled-back segment never sends them.
    if (context.frame) {
      context.frame.outbox.push(message);
      context.frame.pendingOps.push(...holds);
    } else {
      context.root.outbox.push(message);
      context.root.holds.push(...holds);
    }
  }

  readSnapshotValue(ref: ActorDescriptor, key: string): unknown {
    this.current(`Read actor ref ${ref.id}`);
    const entry = snapshots.get(ref.id);
    if (!entry?.data) throw new ActorSnapshotUnavailableError(ref.id);
    return deepFreeze(this.hydrate(structuredClone(entry.data[key])));
  }
}

// Assigned in DurableObjectActorRuntime's static block, the only place that can read #core.
let coreOf: (runtime: DurableObjectActorRuntime) => RuntimeCore;

/**
 * ActorRuntime whose actors each live in their own ActorHost Durable Object.
 * Construct one per worker with the ActorHost namespace binding.
 */
export class DurableObjectActorRuntime extends ActorRuntime {
  readonly #core: RuntimeCore;

  constructor(binding: DurableObjectNamespace<ActorHost>, options: DurableObjectActorRuntimeOptions = {}) {
    super();
    this.#core = new RuntimeCore(
      binding,
      options.scope ?? "default",
      (work) => this.withActiveRuntime(work),
      (info) => this.emitCommit(info),
      options.contextProvider,
    );
  }

  static {
    coreOf = (runtime) => runtime.#core;
  }

  run<Result>(work: () => Result | Promise<Result>): Promise<Awaited<Result>> {
    return this.withActiveRuntime(() => this.#core.run(work));
  }

  spawn<T extends Actor<unknown, unknown>>(
    Type: ActorConstructor<T>,
    input: ActorInput<T>,
    key?: string,
  ): Promise<ActorRef<T>> {
    return this.#core.spawn(Type, input, key);
  }

  resolve<T extends Actor<unknown, unknown>>(
    Type: ActorConstructor<T>,
    key: string,
  ): Promise<ActorRef<T> | null> {
    return this.#core.resolve(Type, key);
  }

  async refreshValues<T extends Actor<unknown, unknown>>(ref: ActorRef<T> | ActorDescriptor): Promise<ActorRef<T>> {
    const { ref: refreshed, version } = await this.#core.refreshValues(ref);
    this.observeRead(refreshed, version);
    return refreshed;
  }

  selfDescriptorOf(instance: object): ActorDescriptor {
    return this.#core.selfDescriptorOf(instance);
  }

  actorContextOf(instance: object): ActorContext {
    return this.#core.actorContextOf(instance);
  }

  async invokeRefAction(ref: ActorDescriptor, actionName: string, args: unknown[]): Promise<unknown> {
    const { value, version, changes } = await this.#core.invokeRefAction(ref, actionName, args);
    this.observeRead(ref, version, undefined, changes);
    return value;
  }

  override async invokeRefActionIdempotently(
    ref: ActorDescriptor,
    actionName: string,
    args: unknown[],
    idempotency: ActorIdempotency,
  ): Promise<unknown> {
    const { value, version, changes } = await this.#core.invokeRefAction(ref, actionName, args, idempotency);
    this.observeRead(ref, version, undefined, changes);
    return value;
  }

  invokeLocalAction(instance: object, actionName: string, args: unknown[], run: () => unknown): unknown {
    return this.#core.invokeLocalAction(instance, actionName, args, run);
  }

  runDetached(ref: ActorDescriptor, actionName: string, args: unknown[], schedule: ActorDetachedSchedule): void {
    this.#core.runDetached(ref, actionName, args, schedule);
  }

  override trackTimer(instance: object, timer: AnyTimer): void {
    this.#core.trackTimer(instance, timer);
  }

  readSnapshotValue(ref: ActorDescriptor, key: string): unknown {
    const value = this.#core.readSnapshotValue(ref, key);
    this.#observeRef(ref, key);
    return value;
  }

  #observeRef(ref: ActorDescriptor, key: string): void {
    const snapshot = snapshots.get(ref.id);
    this.observeRead(ref, snapshot?.data ? snapshot.version : undefined, key);
  }
}

/** The runtime an ActorHost runs its actor's actions under; not part of the package's public surface. */
export const createHostRuntimeCore = (
  binding: DurableObjectNamespace<ActorHost>,
  scope: string,
  contextProvider?: ActorContextProvider,
  onCommit?: (info: ActorCommitInfo) => void,
): RuntimeCore => {
  const runtime = new DurableObjectActorRuntime(binding, { scope, contextProvider });
  if (onCommit) runtime.onCommit(onCommit);
  return coreOf(runtime);
};
