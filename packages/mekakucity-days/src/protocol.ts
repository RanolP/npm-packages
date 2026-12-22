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
}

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
