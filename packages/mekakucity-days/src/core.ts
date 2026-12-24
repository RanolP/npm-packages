import {
  ActorIdempotencyKeyError,
  ActorKilledError,
  ActorReentrancyError,
  ActorRuntimeError,
  NoActiveTransactionError,
  resolveDueAt,
  type ActorDescriptor,
  type ActorDetachedSchedule,
  type ActorIdempotency,
} from "@mekakucity/actors";
import { cloneOrThrow, idempotencyFingerprint, isTimer } from "@mekakucity/actors/runtime";
import type { HostRequestHandler } from "./link.js";
import type { ActorView, CallReply, EffectRecord, FetchRetry, HostRequest, InvokeBody, StateData, TraceContext } from "./protocol.js";
import { ReplayCheck, RunCapture } from "./replay-check.js";
import type { DaysStore, Detached, StoredActor, StoredTimer } from "./store.js";

/** The isolates the actors run in. */
export interface ActorIsolates {
  invoke(actor: string, body: InvokeBody): Promise<unknown>;
  /** Drops the isolates of `actors`. The next invoke of each one must carry `init` again. */
  forget(actors: readonly string[]): Promise<void>;
  close(): Promise<void>;
}

/** Code outside any actor: a `run()` call, or one detached delivery. */
export interface Root {
  /**
   * Store sequences of the messages committed actions sent. They are stored with the action's last commit, so
   * they survive a failure of the root and a restart, but go out only once the root ended.
   */
  readonly committed: number[];
}

/** Where a call chain started, for the callee's ActorContextProvider, and the span its next call goes under. */
interface Chain {
  readonly actors: ReadonlySet<string>;
  readonly carried: unknown;
  readonly origin: ActorDescriptor | undefined;
  readonly trace?: TraceContext | undefined;
  /** The delivery or timer run the chain is part of, whose journal keys start with it. */
  readonly run?: string | undefined;
}

/** The spans of an app isolate of `days --apps` (`__daysApp.trace`); elsewhere there are none. */
interface Tracer {
  readonly enabled: boolean;
  now(): number;
  current(): TraceContext | undefined;
  start(name: string, kind: number, fields: Record<string, unknown>, parent: TraceContext | undefined):
    (TraceContext & { end(result: Record<string, unknown>): void }) | null;
}

const tracer = (): Tracer | undefined => (globalThis as { __daysApp?: { trace?: Tracer } }).__daysApp?.trace;

/** OpenTelemetry's SpanKind.SERVER, which celld gives a Durable Object call too. */
const SERVER = 2;

/**
 * Where an action stands in the journal of a delivery or timer run, which runs again if the process stops during
 * it. `key` is the run's own key for the action that starts it, else `<caller's key>/<n>`.
 */
interface Journaled {
  readonly key: string;
  /** The action that starts the run: its last commit drops the run's journal. */
  readonly run: boolean;
  /** What the action is, so a run that makes another call at this key does not take its answer. */
  readonly call: string;
  /** Calls and spawns the action made so far, which number their keys. */
  calls: number;
  /** Outside effects the action recorded so far, earlier runs of it included, which number their `e` keys. */
  effects: number;
  /** Its first commit kept the state it started from. */
  begun: boolean;
}

/** A `runIdempotently()` call, with the fingerprint of its arguments. */
interface Idempotent extends ActorIdempotency {
  readonly action: string;
  readonly args: string;
}

/** The action an actor is running. Its messages reach the root only if it commits. */
interface Frame {
  readonly root: Root;
  readonly chain: Chain;
  readonly journal: Journaled | undefined;
  /** A `runIdempotently()` run: its last commit keeps its answer under the key, if it returns. */
  readonly idempotent: Idempotent | undefined;
  /** The queued message this action delivers; it leaves the store with the action's last commit. */
  readonly delivers: number | undefined;
  readonly outbox: { readonly target: ActorDescriptor; readonly action: string; readonly args: readonly unknown[]; readonly schedule: ActorDetachedSchedule }[];
  /** The fields the action's commits changed, for the caller's read observers. */
  readonly changed: Set<string>;
  /** What a run's top-level action asked for and got, for its replay check. */
  readonly capture: RunCapture | undefined;
  /** The field of the timer whose run this action is, if it is one. */
  readonly timer: string | undefined;
}

/**
 * One firing of a timer field, kept from its first attempt through its retries: its run's id, which makes the
 * idempotency keys of its requests, and when its first attempt was due. Its last commit voids it with `null`.
 */
type TimerMarker = { readonly at: number; readonly run: string } | null;

const markerKey = (actor: string, field: string): string => `T${JSON.stringify([actor, field])}`;

const namedKey = (type: string, key: string): string => `${type}\0${key}`;

/**
 * The actor contract of days, on actor isolates and a store: committed state and versions, named actors, one
 * mailbox per actor, reentrancy, detached messages and timers. It knows actors by type id and descriptor only,
 * so it runs where the actor classes are not loaded: in the test process, or in the coordinator isolate of an app.
 */
export class DaysCore {
  readonly #isolates: ActorIsolates;
  readonly #stores: DaysStore[];
  readonly #retry: Required<FetchRetry>;
  readonly #replayCheck: boolean;
  /** Replay checks running, by actor. */
  readonly #checks = new Map<string, ReplayCheck>();
  /** Replay checks that failed since `drop()` or `close()` last reported them. */
  readonly #mismatches: ActorRuntimeError[] = [];
  /** Actors whose isolate holds their committed state. */
  readonly #loaded = new Set<string>();
  /** Actors whose isolate ran code during the current fork; `drop()` forgets their isolates. */
  readonly #touched = new Set<string>();
  readonly #mailboxes = new Map<string, Promise<unknown>>();
  readonly #frames = new Map<string, Frame>();
  readonly #deliveries = new Set<Promise<unknown>>();
  /** Sequences of the queued messages being delivered; they leave the store once their delivery settles. */
  readonly #inFlight = new Set<number>();
  /** Sequences of stored messages whose root has not ended yet. */
  readonly #held = new Set<number>();
  /** Timers being run, as `actor\0field`. */
  readonly #firing = new Set<string>();
  /** Timers whose run ended without changing their field, as `actor\0field`; they wait for a restart. */
  readonly #stuck = new Set<string>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Set by `drain()`: nothing more is delivered. */
  #draining = false;
  /**
   * Set by `close()`: a delivery or timer run that its isolate stopping ends stays in the store, so the next
   * runtime runs it again.
   */
  #closing = false;

  /**
   * `connect` starts the isolates, which send the requests of running actions to the handler it gets. `fetchRetry`
   * is how the fetch calls of delivery and timer runs retry. With `replayCheck`, each top-level action of those runs
   * runs again on what it recorded, and `drop()` and `close()` throw how any of them differed.
   */
  constructor(
    connect: (onRequest: HostRequestHandler) => ActorIsolates, store: DaysStore,
    options: { readonly fetchRetry?: FetchRetry; readonly replayCheck?: boolean } = {},
  ) {
    const { retries = 3, network = true, statuses = [] } = options.fetchRetry ?? {};
    this.#retry = { retries, network, statuses };
    this.#replayCheck = options.replayCheck === true;
    this.#stores = [store];
    this.#isolates = connect((actor, request) => this.#answer(actor, request));
    this.#recover();
    // Messages a previous runtime left queued in the store.
    this.#arm();
  }

  root(): Root {
    return { committed: [] };
  }

  /** Ends `root`: the messages its actions committed may go out, and `own`, the root's own sends, are queued. */
  end(root: Root, own: readonly Detached[]): void {
    this.#release(root.committed);
    this.#schedule(own);
  }

  /** Spawns an actor. With `journal`, a key the run journals the spawn at, a run that spawned there already reuses it. */
  async spawn(type: string, input: unknown, key: string | null, journal?: string): Promise<ActorView> {
    const store = this.#store;
    const call = `spawn:${type}`;
    const spawned = journal === undefined ? undefined : store.replied(journal);
    if (spawned?.call === call && store.actor(spawned.value as string)) return this.read({ type, id: spawned.value as string });
    const id = store.newId();
    const cloned = cloneOrThrow(input, (cause) => new ActorRuntimeError("Actor input must be structuredClone-serializable", { cause }));
    this.#touch(id);
    const snapshot = await this.#isolates.invoke(id, { type, init: { input: cloned, snapshot: null, version: 0 } }) as StateData;
    this.#loaded.add(id);
    store.create(id, { type, input: cloned, snapshot }, key, journal === undefined ? undefined : { key: journal, call, value: id });
    return { id, version: 0, snapshot };
  }

  resolve(type: string, key: string): ActorView | null {
    const id = this.#store.named(type, key);
    const stored = id === undefined ? undefined : this.#store.actor(id);
    return id === undefined || !stored ? null : { id, version: stored.version, snapshot: stored.snapshot };
  }

  read(target: ActorDescriptor): ActorView {
    const stored = this.#stored(target);
    return { id: target.id, version: stored.version, snapshot: stored.snapshot };
  }

  /** Runs one action of `target` for code outside any actor, as part of `root`; with `idempotency`, under its key. */
  call(
    root: Root, carried: unknown, target: ActorDescriptor, action: string, args: readonly unknown[], idempotency?: ActorIdempotency,
  ): Promise<CallReply> {
    const chain = { actors: new Set<string>(), carried, origin: undefined, trace: tracer()?.current() };
    return this.#call(root, chain, target, action, args, undefined, undefined, undefined, idempotency);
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
    await this.#settled();
    this.#stores.pop()!.close();
    const touched = [...this.#touched];
    this.#touched.clear();
    for (const id of touched) this.#loaded.delete(id);
    this.#held.clear();
    this.#stuck.clear();
    await this.#isolates.forget(touched);
    this.#arm();
    this.#reportMismatches();
  }

  /**
   * Stops delivering and waits for running actions. Messages and timers that were not delivered yet stay in the
   * store for the next runtime on it.
   */
  async drain(): Promise<void> {
    this.#draining = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#settled();
  }

  /** Stops deliveries and the isolates, then closes the store. */
  async close(): Promise<void> {
    this.#draining = true;
    this.#closing = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#isolates.close();
    for (const store of this.#stores.splice(0).reverse()) store.close();
    this.#reportMismatches();
  }

  #reportMismatches(): void {
    const found = this.#mismatches.splice(0);
    if (found.length === 1) throw found[0];
    if (found.length > 1) throw new AggregateError(found, `${found.length} replay checks failed`);
  }

  get #store(): DaysStore {
    return this.#stores[this.#stores.length - 1]!;
  }

  async #settled(): Promise<void> {
    while (this.#mailboxes.size > 0 || this.#deliveries.size > 0) {
      await Promise.allSettled([...this.#mailboxes.values(), ...this.#deliveries]);
    }
  }

  #stored(target: ActorDescriptor): StoredActor {
    const stored = this.#store.actor(target.id);
    if (!stored || stored.type !== target.type) throw new ActorKilledError(target.id);
    return stored;
  }

  /**
   * After a stop during delivery and timer runs, puts each actor an unfinished action of theirs committed to back
   * at the state the action started from. The runs go again, and the calls their actions finished answer from the
   * journal instead of running twice.
   */
  #recover(): void {
    for (const { key, actor, snapshot } of this.#store.unfinished()) {
      const stored = this.#store.actor(actor);
      this.#store.write({ ...(stored ? { commit: { actor, changed: snapshot, version: stored.version + 1 } } : {}), finish: { key } });
    }
  }

  /**
   * Runs one action in the target's mailbox. Joins the mailbox synchronously, so callers keep their order. With
   * `key`, the action is journaled there: a run that finished it already answers from the journal. With
   * `idempotency`, a run that returned under its key within its window answers instead of a new run.
   */
  #call(
    root: Root, chain: Chain, target: ActorDescriptor, action: string, args: readonly unknown[], delivers?: number,
    timer?: string, key?: string, idempotency?: ActorIdempotency,
  ): Promise<CallReply> {
    const call = `${target.id}.${action}`;
    try {
      this.#stored(target);
      const replied = key === undefined ? undefined : this.#store.replied(key);
      if (replied?.call === call) {
        const after = this.#stored(target);
        return Promise.resolve({ value: replied.value, version: after.version, snapshot: after.snapshot });
      }
    } catch (error) {
      return Promise.reject(error);
    }
    if (chain.actors.has(target.id)) return Promise.reject(new ActorReentrancyError(target.id));
    const spans = tracer()?.enabled ? tracer() : undefined;
    const queued = spans?.now() ?? 0;
    return this.#enqueue(target.id, async () => {
      // Checked in the mailbox: a call with the same key that ran just before this one kept its answer already.
      const idempotent = idempotency && { ...idempotency, action, args: await idempotencyFingerprint(args) };
      const stored = this.#stored(target);
      const kept = idempotent && this.#store.remembered(target.id, action, idempotent.key);
      if (idempotent && kept && kept.expiresAt > Date.now()) {
        if (kept.args !== idempotent.args) throw new ActorIdempotencyKeyError(target.id, action, idempotent.key);
        return { value: kept.value, version: stored.version, snapshot: stored.snapshot };
      }
      // The action's span, with the time it waited in the mailbox; calls it makes go under it.
      const span = spans?.start(`${target.type}.${action}`, SERVER, { cell: target.id, queue_wait_us: spans.now() - queued }, chain.trace) ?? null;
      const trace = span ? { traceId: span.traceId, spanId: span.spanId } : chain.trace;
      const recorded = key === undefined ? [] : this.#recorded(key);
      const journal = key === undefined
        ? undefined
        : { key, run: delivers !== undefined || timer !== undefined, call, calls: 0, effects: recorded.length, begun: false };
      const { run, carried, origin } = chain;
      const body: InvokeBody = {
        type: target.type, action, args, carried, origin, ...(timer === undefined ? {} : { timer }), ...(trace ? { trace } : {}),
        ...(journal || idempotent ? { journaled: true as const } : {}),
        ...(journal && run !== undefined
          ? { effects: { run: JSON.stringify([this.#store.identity, run]), path: journal.key.slice(run.length), recorded, retry: this.#retry } }
          : {}),
      };
      const capture = this.#replayCheck && journal?.run ? new RunCapture(recorded, this.#bodies(journal.key, recorded)) : undefined;
      const frame: Frame = {
        root, chain: { ...chain, actors: new Set([...chain.actors, target.id]), trace }, journal, idempotent, delivers, outbox: [],
        changed: new Set(), capture, timer,
      };
      this.#frames.set(target.id, frame);
      try {
        // A run that goes again after a restart starts in a fresh isolate, so the first run must start in one too,
        // or module state that earlier actions left would make the two differ.
        if (journal && this.#loaded.delete(target.id)) await this.#isolates.forget([target.id]);
        // The action's last commit stored or dropped the messages it sent.
        const value = await this.#invoke(target.id, stored, body);
        span?.end({});
        const after = this.#stored(target);
        return {
          value, version: after.version, snapshot: after.snapshot, changes: { since: stored.version, fields: [...frame.changed] },
        };
      } catch (error) {
        span?.end({ ok: false, error: String((error as Error | null)?.message ?? error) });
        throw error;
      } finally {
        this.#frames.delete(target.id);
        if (capture && !this.#closing) await this.#check(target, stored, body, capture);
      }
    });
  }

  /**
   * Runs `body` again in a fresh isolate of `target`, from the state `stored` it first started from, answering it
   * from `capture`. The isolate is dropped afterwards, so the next action loads the committed state.
   */
  async #check(target: ActorDescriptor, stored: StoredActor, body: InvokeBody, capture: RunCapture): Promise<void> {
    const check = capture.check();
    this.#checks.set(target.id, check);
    this.#touch(target.id);
    this.#loaded.delete(target.id);
    try {
      await this.#isolates.forget([target.id]);
      await this.#isolates.invoke(target.id, { type: target.type, init: { input: stored.input, snapshot: stored.snapshot, version: stored.version } });
      // How the rerun ends is not the check's question: its last commit, which says, is one of the requests it compares.
      await this.#isolates.invoke(target.id, { ...body, effects: { ...body.effects!, recorded: capture.effects, check: true } }).catch(() => {});
    } finally {
      this.#checks.delete(target.id);
      await this.#isolates.forget([target.id]);
    }
    const mismatch = check.done();
    if (mismatch === undefined) return;
    const error = new ActorRuntimeError(`The rerun of ${target.type}.${body.action} on ${target.id} differs from its first run: ${mismatch}`);
    console.error(`days: replay check failed: ${error.message}`);
    this.#mismatches.push(error);
  }

  /** The bodies kept apart from the records at journal key `key`, by position. */
  #bodies(key: string, recorded: readonly EffectRecord[]): Map<number, string> {
    const bodies = new Map<number, string>();
    for (const [position, record] of recorded.entries()) {
      if (record.kind !== "fetch" || record.response.body !== undefined) continue;
      const body = this.#store.replied(`${key}/e${position}/body`);
      if (body) bodies.set(position, body.value as string);
    }
    return bodies;
  }

  /** The outside effects an earlier run of the action at journal key `key` recorded, in the order it recorded them. */
  #recorded(key: string): EffectRecord[] {
    const recorded: EffectRecord[] = [];
    for (let reply; (reply = this.#store.replied(`${key}/e${recorded.length}`)) !== undefined;) recorded.push(reply.value as EffectRecord);
    return recorded;
  }

  async #invoke(id: string, stored: StoredActor, body: InvokeBody): Promise<unknown> {
    this.#touch(id);
    for (;;) {
      try {
        if (!this.#loaded.has(id)) {
          // From the store: an isolate the host dropped lost what the actor did after its last commit.
          const current = this.#store.actor(id) ?? stored;
          await this.#isolates.invoke(id, { type: current.type, init: { input: current.input, snapshot: current.snapshot, version: current.version } });
          this.#loaded.add(id);
        }
        return await this.#isolates.invoke(id, body);
      } catch (error) {
        // The host dropped the actor's isolate for going over its limits. An invoke that did not run in it, the one
        // that loads the actor included, runs again in a fresh one; one that did fails, as a crash would fail it.
        const lost = (error as { isolateLost?: "ran" | "unstarted" } | null)?.isolateLost;
        if (lost === undefined) throw error;
        this.#loaded.delete(id);
        if (lost === "ran") throw error;
      }
    }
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
    const check = this.#checks.get(actor);
    if (check) return check.answer(request);
    const frame = this.#frames.get(actor);
    if (!frame) throw new NoActiveTransactionError(`Actor ${actor} ${request.op} outside an action`);
    const { capture } = frame;
    if (!capture || request.op === "body") return this.#handle(actor, frame, request);
    if (request.op === "effect") {
      capture.effect(request.record, request.apart);
      return this.#handle(actor, frame, request);
    }
    return capture.request(request, () => this.#handle(actor, frame, request));
  }

  #handle(actor: string, frame: Frame, request: HostRequest): unknown {
    switch (request.op) {
      case "commit": {
        const stored = this.#store.actor(actor);
        if (!stored) throw new ActorKilledError(actor);
        const { changed, end, result } = request;
        const { journal, idempotent } = frame;
        // A commit with no changes only carries messages, and keeps the version for read observers.
        const version = Object.keys(changed).length > 0 ? stored.version + 1 : stored.version;
        for (const key of Object.keys(changed)) frame.changed.add(key);
        const committedAt = Date.now();
        const sent = frame.outbox.splice(0);
        const send = end === "return"
          ? sent.map(({ schedule, ...message }) => ({ ...message, dueAt: resolveDueAt(schedule, committedAt) }))
          : [];
        // The last commit of a delivered action settles its message in the same write, so a restart never runs
        // an action twice once it finished.
        // A journaled action keeps the state it started from with its first commit, until its last; that one keeps
        // its answer, or ends the run's journal for the action that starts the run.
        const begins = journal && !end && !journal.begun && version !== stored.version;
        if (begins) journal.begun = true;
        // A timer's firing ends with its run, unless the run leaves a retry of it in its field.
        const field = journal && end && journal.run ? frame.timer : undefined;
        const after = field === undefined ? undefined : field in changed ? changed[field] : stored.snapshot[field];
        const fired = field !== undefined && !(isTimer(after) && after.attempt > 0) ? markerKey(actor, field) : undefined;
        const sequences = this.#store.write({
          ...(version === stored.version ? {} : { commit: { actor, changed, version } }),
          send,
          ...(end && frame.delivers !== undefined ? { settle: frame.delivers } : {}),
          ...(begins ? { begin: { key: journal.key, actor, snapshot: stored.snapshot } } : {}),
          ...(journal && end && journal.run ? { forget: journal.key } : {}),
          ...(fired === undefined ? {} : { finish: { key: fired, reply: { key: fired, call: "timer", value: null satisfies TimerMarker } } }),
          ...(journal && end && !journal.run
            ? { finish: { key: journal.key, ...(end === "return" ? { reply: { key: journal.key, call: journal.call, value: result } } : {}) } }
            : {}),
          ...(idempotent && end === "return"
            ? {
              remember: {
                actor, action: idempotent.action, key: idempotent.key, args: idempotent.args, value: result,
                expiresAt: committedAt + idempotent.windowMs,
              },
            }
            : {}),
        });
        for (const sequence of sequences) this.#held.add(sequence);
        frame.root.committed.push(...sequences);
        // The commit may have stored, replaced or cleared a timer.
        this.#arm();
        return version;
      }
      case "spawn":
        return this.spawn(request.type, request.input, request.key, this.#nextKey(frame));
      case "resolve":
        return this.resolve(request.type, request.key);
      case "read":
        return this.read(request.target);
      case "call":
        return this.#call(
          frame.root, frame.chain, request.target, request.action, request.args, undefined, undefined, this.#nextKey(frame), request.idempotency,
        );
      case "effect": {
        const { journal } = frame;
        if (!journal) throw new ActorRuntimeError(`Actor ${actor} journaled an effect outside a run`);
        const key = `${journal.key}/e${journal.effects++}`;
        // The body goes first: a record never names one the journal does not hold.
        if (request.apart !== undefined) this.#store.write({ finish: { key: `${key}/body`, reply: { key: `${key}/body`, call: "body", value: request.apart } } });
        this.#store.write({ finish: { key, reply: { key, call: `effect:${request.record.kind}`, value: request.record } } });
        return null;
      }
      case "body": {
        const key = frame.journal && `${frame.journal.key}/e${request.effect}/body`;
        const body = key === undefined ? undefined : this.#store.replied(key);
        if (!body) throw new ActorRuntimeError(`Actor ${actor} has no journaled body at effect ${request.effect}`);
        return body.value;
      }
      case "mismatch":
        throw new ActorRuntimeError(`Actor ${actor} reported a replay mismatch outside a replay check`);
      case "detach":
        frame.outbox.push({ target: request.target, action: request.action, args: request.args, schedule: request.schedule });
        return null;
    }
  }

  /** The journal key of the next call or spawn a journaled action makes. */
  #nextKey(frame: Frame): string | undefined {
    return frame.journal && `${frame.journal.key}/${frame.journal.calls++}`;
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
    if (this.#draining) return;
    const message = this.#store.pending().find((candidate) => this.#deliverable(candidate.sequence));
    const timer = this.#store.timers().find((candidate) => this.#runnable(candidate));
    const next = Math.min(message?.dueAt ?? Infinity, timer?.at ?? Infinity);
    if (next === Infinity) return;
    const armed = setTimeout(() => this.#deliverDue(), Math.max(0, next - Date.now()));
    // Node would otherwise stay up for a message due later; a days isolate has no such wait to skip.
    (armed as { unref?(): void }).unref?.();
    this.#timer = armed;
  }

  #deliverDue(): void {
    const now = Date.now();
    const due = this.#store.pending().filter((message) => message.dueAt <= now && this.#deliverable(message.sequence));
    for (const message of due) {
      this.#inFlight.add(message.sequence);
      const root = this.root();
      // A failed delivery is dropped; messages its action committed before failing still go out. The action's
      // last commit already settled the message if it wrote anything; this settles it otherwise.
      const key = `m${message.sequence}`;
      // A detached action carries no context, and starts a chain that originates at its actor.
      const chain: Chain = { actors: new Set(), carried: undefined, origin: message.target, run: key };
      const settle = () => {
        if (this.#closing) return;
        this.#inFlight.delete(message.sequence);
        this.#store.write({ settle: message.sequence, forget: key });
        this.#release(root.committed);
      };
      const delivery = this.#call(root, chain, message.target, message.action, message.args, message.sequence, undefined, key)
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
    const root = this.root();
    // A retry goes on with the run its first attempt started, so the outside calls it makes again carry the same
    // idempotency keys; the marker keeps that run's id, made at random so no other firing shares it. A first
    // attempt that runs again after a restart finds the marker of its firing by when it was due; one of a firing that
    // ended, or of an earlier timer of the field, is replaced. A store from before markers has none for a retry,
    // which then starts a run of its own.
    const marker = markerKey(actor, field);
    const kept = this.#store.replied(marker)?.value as TimerMarker | undefined;
    let id = kept?.run;
    if (timer.attempt === 0 ? kept?.at !== timer.at : id === undefined) {
      id = crypto.randomUUID();
      const value: TimerMarker = { at: timer.at, run: id };
      this.#store.write({ finish: { key: marker, reply: { key: marker, call: "timer", value } } });
    }
    const run = `t${JSON.stringify([actor, field, id])}`;
    // Like a detached action, a timer's run carries no context and starts a chain that originates at its actor.
    const chain: Chain = { actors: new Set(), carried: undefined, origin: target, run };
    const settle = (error?: unknown) => {
      if (this.#closing) return;
      this.#firing.delete(key);
      // Each attempt starts from a fresh journal; the marker stays while the field holds a retry.
      this.#store.write({ forget: run });
      const next = this.#store.actor(actor)?.snapshot[field];
      if (!isTimer(next) || next.attempt === 0) this.#store.write({ forget: marker });
      if (this.#store.actor(actor)?.snapshot[field] === timer) {
        // The run failed before the isolate could write its field, so running it again would fail the same way.
        this.#stuck.add(key);
        console.error(`days: timer ${field} of actor ${actor} could not run`, error);
      }
      this.#release(root.committed);
    };
    const running = this.#call(root, chain, target, timer.$timer, timer.params, undefined, field, run)
      .then(() => settle(), settle)
      .finally(() => this.#deliveries.delete(running));
    this.#deliveries.add(running);
  }

  #runnable({ actor, field }: StoredTimer): boolean {
    const key = namedKey(actor, field);
    return !this.#firing.has(key) && !this.#stuck.has(key);
  }
}
