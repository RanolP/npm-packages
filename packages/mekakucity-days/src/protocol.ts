import type { ActorCallChanges, ActorDescriptor, ActorDetachedSchedule, ActorIdempotency } from "@mekakucity/actors";
import type { Encoded } from "./codec.js";

/**
 * Lines between the test process and the days host. Every `body`, `value` and `error` is codec-encoded.
 *
 * - test process → host: {@link InvokeLine}, {@link ForgetLine}, {@link ReplyLine}
 * - host → test process: {@link DoneLine}, {@link RequestLine}
 */
export interface InvokeLine {
  readonly t: "invoke";
  readonly id: number;
  /** Routes the line to this actor's isolate; the host starts one on first use. */
  readonly actor: string;
  readonly body: Encoded;
}

/** Drops the isolates of `actors`; each one's next invoke must carry `init` again. */
export interface ForgetLine {
  readonly t: "forget";
  readonly id: number;
  readonly actors: readonly string[];
}

export type DoneLine =
  | { readonly t: "done"; readonly id: number; readonly ok: true; readonly value?: Encoded }
  | { readonly t: "done"; readonly id: number; readonly ok: false; readonly error: Encoded };

export interface RequestLine {
  readonly t: "req";
  readonly id: number;
  readonly actor: string;
  readonly body: Encoded;
}

export type ReplyLine =
  | { readonly t: "reply"; readonly id: number; readonly ok: true; readonly value: Encoded }
  | { readonly t: "reply"; readonly id: number; readonly ok: false; readonly error: Encoded };

export type StateData = Record<string, unknown>;

/**
 * What an isolate runs. `init` constructs the actor first, restoring `snapshot` at `version` when given; an
 * invoke with `init` and no `action` answers with the new actor's state. `carried` and `origin` are what the
 * isolate's ActorContextProvider builds `this.ctx` from.
 */
export interface InvokeBody {
  readonly type: string;
  readonly init?: { readonly input: unknown; readonly snapshot: StateData | null; readonly version: number };
  readonly action?: string;
  readonly args?: readonly unknown[];
  readonly carried?: unknown;
  readonly origin?: ActorDescriptor;
  /** The `@state` field whose due timer this invoke runs. */
  readonly timer?: string;
  /** The span of the action, which the isolate runs it inside. */
  readonly trace?: TraceContext;
  /**
   * The action's answer is kept with its last commit: it may run again after a restart, or it runs under a
   * `runIdempotently()` key. Its last commit is sent even with no changes, and carries its result when it returns.
   */
  readonly journaled?: true;
  /**
   * The action is part of a delivery or timer run that may go again: its outside effects are journaled. `run` names
   * the run, `path` the action's place in it, and `recorded` holds what an earlier run of this action recorded.
   */
  readonly effects?: {
    readonly run: string;
    readonly path: string;
    readonly recorded: readonly EffectRecord[];
    readonly retry: Required<FetchRetry>;
    /**
     * The rerun of a replay check: nothing outside runs for real. A request the first run did not make fails, and
     * so does any other way the rerun differs, which the isolate reports with `mismatch`.
     */
    readonly check?: true;
  };
}

/**
 * How a journaled action's fetch retries a failure that may pass, in place and with the same idempotency key,
 * before the action sees it. Each retry waits twice as long as the one before, from 250 ms, or as long as the
 * response's `retry-after` asks, up to 30 s; a response that asks for longer is the action's to handle.
 */
export interface FetchRetry {
  /** Retries after this many failures at most. 3 by default; 0 turns retries off. */
  readonly retries?: number;
  /**
   * Retries a request that got no response, such as a refused or reset connection, when sending it again is safe:
   * its method is idempotent (`GET`, `HEAD`, `OPTIONS`, `TRACE`, `PUT`, `DELETE`), or the app set its own
   * `idempotency-key`, which says its server acts on the request once. On by default.
   */
  readonly network?: boolean;
  /**
   * Response statuses to retry, such as 429 and 503, for any method. None by default: a server may have acted on
   * the request.
   */
  readonly statuses?: readonly number[];
}

/** A clock or random value an action read: `now` and `perf` in milliseconds, `bytes` in base64. */
export type NondetValue =
  | readonly ["now" | "perf" | "random", number]
  | readonly ["bytes" | "uuid", string];

/** A response as the journal keeps it, its body in base64; a body over 64 KiB is kept apart, so `body` is absent. */
export interface RecordedResponse {
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body?: string;
}

/**
 * One outside effect of a journaled action, in the order they completed: the clock and random values read since
 * the previous record, a fetch, by its position among the action's fetch calls and a hash of its request, or a
 * timer firing.
 */
export type EffectRecord =
  | { readonly kind: "values"; readonly values: readonly NondetValue[] }
  | { readonly kind: "fetch"; readonly call: number; readonly fingerprint: string; readonly response: RecordedResponse }
  /** A `setTimeout` of the action firing, by its position among the action's `setTimeout` calls, and its delay. */
  | { readonly kind: "timer"; readonly call: number; readonly ms: number }
  /**
   * A rerun asking for something the run before it did not: it had made `fetches` fetch and `timers` `setTimeout`
   * calls and read back `values` values. The records after it replace what the earlier run recorded past there.
   */
  | { readonly kind: "diverge"; readonly fetches: number; readonly timers: number; readonly values: number };

/** A span, as a trace context: what work under it records as its parent. */
export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
}

/** What an isolate asks the test process for while one of its actions runs. */
export type HostRequest =
  /**
   * `changed` holds only the fields whose values changed since the actor's last commit. `end` marks the
   * action's last commit: `return` commits the detached messages it sent with it, `throw` drops them.
   */
  | { readonly op: "commit"; readonly changed: StateData; readonly end?: "return" | "throw"; readonly result?: unknown }
  | { readonly op: "spawn"; readonly type: string; readonly input: unknown; readonly key: string | null }
  | { readonly op: "resolve"; readonly type: string; readonly key: string }
  | {
    readonly op: "call";
    readonly target: ActorDescriptor;
    readonly action: string;
    readonly args: readonly unknown[];
    readonly idempotency?: ActorIdempotency;
  }
  | { readonly op: "read"; readonly target: ActorDescriptor }
  /**
   * Journals an outside effect of the running action; only an action with `effects` sends it. `apart` holds a
   * response body too long for the record, which the journal keeps beside it.
   */
  | { readonly op: "effect"; readonly record: EffectRecord; readonly apart?: string }
  /** The body kept apart from the `effect`-th record in the running action's `effects.recorded`. */
  | { readonly op: "body"; readonly effect: number }
  /** How the rerun of a replay check differs from what it replays; only a rerun with `effects.check` sends it. */
  | { readonly op: "mismatch"; readonly detail: string }
  | {
    readonly op: "detach";
    readonly target: ActorDescriptor;
    readonly action: string;
    readonly args: readonly unknown[];
    readonly schedule: ActorDetachedSchedule;
  };

/** An actor's committed state: the answer to `spawn`, `resolve` and `read`. */
export interface ActorView {
  readonly id: string;
  readonly version: number;
  readonly snapshot: StateData;
}

/** The answer to `call`: the result, then the callee's state after the action. */
export interface CallReply {
  readonly value: unknown;
  readonly version: number;
  readonly snapshot: StateData;
  /** What the action's commits changed; absent for an answer kept from an earlier run. */
  readonly changes?: ActorCallChanges;
}
