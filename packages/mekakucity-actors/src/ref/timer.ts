import { ActorRuntimeError } from "../runtime/errors.js";
import { MAX_ACTOR_DUE_AT } from "../runtime/actor-runtime.js";
import { cloneOrThrow } from "../state/clone.js";
import { deepFreeze } from "../state/freeze.js";
import type { StateData } from "../state/snapshot.js";
import { normalizeActorSchedule } from "./schedule.js";
import type { ActorScheduleOptions, Cloneable } from "./types.js";

/** A timer that runs `$timer` with `params` at `at`, after `attempt` failed runs. */
export interface TimerOf<Action extends string, Args extends readonly unknown[]> {
  readonly $timer: Action;
  readonly params: Readonly<Args>;
  /** Epoch milliseconds. */
  readonly at: number;
  readonly attempt: number;
}

/**
 * A timer on an actor of type `T`. Store it in an `@state` field: the field is the timer's name, assigning another
 * timer replaces it, and assigning `null` cancels it. `Timer<this>` may run any action of the actor, and
 * `Timer<this, "a">` only `a`. `schedule(...)` checks the params against the action when it makes the timer, so
 * the field type leaves them untyped; that keeps `this` usable here.
 */
export type Timer<_T, Actions extends string = string> = TimerOf<Actions, readonly Cloneable[]>;

/** A timer of any action, as runtimes see it. */
export type AnyTimer = TimerOf<string, readonly unknown[]>;

/** How long a runtime waits before each retry of a timer whose action failed: 6 retries, from 2 seconds. */
export const TIMER_RETRY_DELAYS_MS: readonly number[] = Object.freeze([2_000, 4_000, 8_000, 16_000, 32_000, 64_000]);

export const isTimer = (value: unknown): value is AnyTimer => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const timer = value as Record<string, unknown>;
  return Object.keys(timer).length === 4
    && typeof timer.$timer === "string"
    && Array.isArray(timer.params)
    && typeof timer.at === "number"
    && Number.isInteger(timer.attempt);
};

export const createTimer = (action: string, options: ActorScheduleOptions, params: readonly unknown[]): AnyTimer => {
  const schedule = normalizeActorSchedule(options);
  const at = "afterMs" in schedule ? Date.now() + schedule.afterMs : schedule.dueAt;
  if (Math.abs(at) > MAX_ACTOR_DUE_AT) throw new ActorRuntimeError("Timer due time must be within the valid Date range");
  const cloned = cloneOrThrow([...params], (cause) => new ActorRuntimeError("Timer params must be structuredClone-serializable", { cause }));
  return deepFreeze({ $timer: action, params: cloned, at, attempt: 0 });
};

/** Whether `error` tells the runtime that running its action again cannot help: its `name` is `NonRetryableError`. */
export const isNonRetryableError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { name?: unknown }).name === "NonRetryableError";

/**
 * The timer to store after `timer`'s action failed with `error` at `now`, or `null` once its retries are used up or
 * `error` is non-retryable.
 */
export const retryTimer = (timer: AnyTimer, now: number, error: unknown): AnyTimer | null => {
  if (isNonRetryableError(error)) return null;
  const delay = TIMER_RETRY_DELAYS_MS[timer.attempt];
  return delay === undefined ? null : deepFreeze({ ...timer, at: now + delay, attempt: timer.attempt + 1 });
};

/** The `@state` fields of `state` that hold a timer. */
export const timersIn = (state: StateData): [field: string, timer: AnyTimer][] =>
  Object.entries(state).filter((entry): entry is [string, AnyTimer] => isTimer(entry[1]));
