import { AsyncLocalStorage } from "node:async_hooks";
import type { Actor } from "../core/actor.js";
import type { ActorInput, ActorRef } from "../ref/types.js";
import type { ActorIdempotency } from "../ref/idempotency.js";
import type { AnyTimer } from "../ref/timer.js";
import { ActorRuntimeError, NoActiveActorRuntimeError } from "./errors.js";
import type { ActorCommitInfo, ActorCommitListener, ActorContext } from "./actor-context.js";

export type ActorConstructor<T extends Actor<unknown, unknown>> = new (input: ActorInput<T>) => T;

export interface ActorDescriptor {
  readonly type: string;
  readonly id: string;
}

/** What the commits of one action call did to the actor it called. */
export interface ActorCallChanges {
  /** The actor's version when the call started to run. Its commits took the actor from here to the reply's version. */
  readonly since: number;
  /** Every `@state` field those commits changed. */
  readonly fields: readonly string[];
}

export interface ActorReadInfo {
  readonly actor: ActorDescriptor;
  readonly version: number | undefined;
  /** The `@state` field that was read; absent for a whole-actor read, which depends on every field. */
  readonly key?: string;
  /**
   * On the reply of an action call, what the call's own commits changed, so a reader holding the actor at
   * `since` can tell which of its fields moved. Commits before `since`, such as those of actions that ran ahead of
   * the call in the actor's mailbox, are not in it. Absent when the runtime cannot tell, as for a call answered
   * from an idempotency key or a journal without running.
   */
  readonly changes?: ActorCallChanges;
}

export type ActorReadObserver = (info: ActorReadInfo) => void;

export type ActorDetachedSchedule =
  | { readonly afterMs: number }
  | { readonly dueAt: number };

export const MAX_ACTOR_DUE_AT = 8_640_000_000_000_000;

export type PendingActorMessage<Message extends object> = Message & {
  readonly schedule: ActorDetachedSchedule;
  readonly dueAt?: never;
};

export type DueActorMessage<Message extends object> = Omit<PendingActorMessage<Message>, "schedule" | "dueAt"> & {
  readonly schedule?: never;
  readonly dueAt: number;
};

export const resolveDueAt = (schedule: ActorDetachedSchedule, committedAt: number): number => {
  const dueAt = "afterMs" in schedule ? committedAt + schedule.afterMs : schedule.dueAt;
  if (!Number.isFinite(dueAt) || Math.abs(dueAt) > MAX_ACTOR_DUE_AT) {
    throw new ActorRuntimeError("Detached message due time must be within the valid Date range");
  }
  return dueAt;
};

export const resolveActorMessage = <Message extends object>(
  message: PendingActorMessage<Message>,
  committedAt: number,
): DueActorMessage<Message> => {
  const { schedule, dueAt: _dueAt, ...pending } = message;
  return { ...pending, dueAt: resolveDueAt(schedule, committedAt) };
};

const activeRuntime = new AsyncLocalStorage<ActorRuntime>();
const activeReadObservers = new AsyncLocalStorage<readonly ActorReadObserver[]>();

export abstract class ActorRuntime {
  readonly #commitListeners = new Set<ActorCommitListener>();

  protected withActiveRuntime<Result>(work: () => Result): Result {
    return activeRuntime.run(this, work);
  }

  static current(operation: string): ActorRuntime {
    const runtime = activeRuntime.getStore();
    if (!runtime) throw new NoActiveActorRuntimeError(operation);
    return runtime;
  }

  static observeReads<Result>(work: () => Result, onRead: ActorReadObserver): Result {
    const observers = [...(activeReadObservers.getStore() ?? []), onRead];
    return activeReadObservers.run(observers, work);
  }

  protected withoutReadObservers<Result>(work: () => Result): Result {
    return activeReadObservers.exit(work);
  }

  protected observeRead(actor: ActorDescriptor, version: number | undefined, key?: string, changes?: ActorCallChanges): void {
    const descriptor = { type: actor.type, id: actor.id };
    const info: ActorReadInfo = {
      actor: descriptor,
      version,
      ...(key === undefined ? {} : { key }),
      ...(changes === undefined ? {} : { changes: { since: changes.since, fields: [...changes.fields] } }),
    };
    for (const observer of activeReadObservers.getStore() ?? []) observer(info);
  }

  /**
   * Subscribes to versions persisted by actors hosted in this runtime's isolate.
   * Invocation is synchronous, best-effort, and at most once. Returned promises are not awaited.
   * Listener throws and rejections do not fail the action.
   */
  onCommit(listener: ActorCommitListener): () => void {
    this.#commitListeners.add(listener);
    return () => this.#commitListeners.delete(listener);
  }

  protected emitCommit(info: ActorCommitInfo): void {
    for (const listener of this.#commitListeners) {
      try {
        const result: unknown = listener(info);
        if (result instanceof Promise) result.catch(() => {});
      } catch {
        // Commit listeners observe persisted state and cannot roll it back.
      }
    }
  }

  abstract run<Result>(work: () => Result | Promise<Result>): Promise<Awaited<Result>>;
  abstract spawn<T extends Actor<unknown, unknown>>(
    Type: ActorConstructor<T>,
    input: ActorInput<T>,
    key?: string,
  ): Promise<ActorRef<T>>;
  abstract resolve<T extends Actor<unknown, unknown>>(
    Type: ActorConstructor<T>,
    key: string,
  ): Promise<ActorRef<T> | null>;
  abstract refreshValues<T extends Actor<unknown, unknown>>(ref: ActorRef<T> | ActorDescriptor): Promise<ActorRef<T>>;
  abstract selfDescriptorOf(instance: object): ActorDescriptor;
  abstract actorContextOf(instance: object): ActorContext;
  abstract invokeRefAction(ref: ActorDescriptor, actionName: string, args: unknown[]): Promise<unknown>;
  /**
   * Sends an action through a reference under an idempotency key. A run that returns keeps its result with the
   * target's last commit; a call with the same key within `windowMs` answers that result without running. A
   * runtime that cannot keep the key with the commit keeps this default, which refuses the call.
   */
  invokeRefActionIdempotently(
    _ref: ActorDescriptor,
    actionName: string,
    _args: unknown[],
    _idempotency: ActorIdempotency,
  ): Promise<unknown> {
    return Promise.reject(new ActorRuntimeError(`${this.constructor.name} cannot run ${actionName} idempotently`));
  }
  abstract invokeLocalAction(instance: object, actionName: string, args: unknown[], run: () => unknown): unknown;
  abstract runDetached(
    ref: ActorDescriptor,
    actionName: string,
    args: unknown[],
    schedule: ActorDetachedSchedule,
  ): void;
  abstract readSnapshotValue(ref: ActorDescriptor, key: string): unknown;

  /**
   * Called when `instance`'s action makes `timer` with `this.asRef.<action>.schedule(...)`. A runtime that checks
   * every timer an action made ends up in its state overrides this; the default does nothing.
   */
  trackTimer(_instance: object, _timer: AnyTimer): void {}
}
