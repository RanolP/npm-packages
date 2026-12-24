import { ActorRuntimeError, type ActorDescriptor } from "@mekakucity/actors";
import { isTimer } from "@mekakucity/actors/runtime";
import type { StateData } from "./protocol.js";

/** An actor's committed state. */
export interface StoredActor {
  readonly type: string;
  readonly input: unknown;
  readonly snapshot: StateData;
  readonly version: number;
}

/** A detached message, due at an absolute time in epoch milliseconds. */
export interface Detached {
  readonly target: ActorDescriptor;
  readonly action: string;
  readonly args: readonly unknown[];
  readonly dueAt: number;
}

/** A queued detached message. `sequence` orders messages with the same due time and identifies the message. */
export interface Delivery extends Detached {
  readonly sequence: number;
}

/** A timer stored in an actor's `@state` field, due at `at` in epoch milliseconds. */
export interface StoredTimer {
  readonly actor: string;
  readonly field: string;
  readonly at: number;
}

/**
 * The call journal of a delivery or timer run that may run again after a restart. Keys form a tree: the run's own
 * key, then `<parent>/<n>` for the n-th call or spawn an action under that key made.
 */
export interface JournalEntry {
  /** The state an action under `key` started from, kept from its first commit until its last. */
  readonly key: string;
  readonly actor: string;
  readonly snapshot: StateData;
}

/** What a finished call or spawn answered, and what it was, so a run that made another one does not reuse it. */
export interface JournalReply {
  readonly key: string;
  readonly call: string;
  readonly value: unknown;
}

/**
 * What a `runIdempotently()` run of `action` on `actor` under `key` answered, kept with the run's last commit until
 * `expiresAt`. `args` is the fingerprint of the arguments it ran with.
 */
export interface IdempotentRecord {
  readonly actor: string;
  readonly action: string;
  readonly key: string;
  readonly args: string;
  readonly value: unknown;
  readonly expiresAt: number;
}

/** What one {@link DaysStore.write} changes, all or nothing. */
export interface StoreWrite {
  /** An actor's commit: the state fields that changed, and the version they make. */
  readonly commit?: { readonly actor: string; readonly changed: StateData; readonly version: number };
  /** Detached messages to queue. */
  readonly send?: readonly Detached[];
  /** A queued message that was delivered or dropped. Settling a message that is not queued does nothing. */
  readonly settle?: number;
  /** Keeps the state an action started from, at its first commit. */
  readonly begin?: JournalEntry;
  /** Ends an action under a journal key: drops its start state, and keeps its answer when given. */
  readonly finish?: { readonly key: string; readonly reply?: JournalReply };
  /** Drops the journal of a run, every key under it included, once the run settled. */
  readonly forget?: string;
  /** Keeps a `runIdempotently()` answer, and drops the ones whose window ended. */
  readonly remember?: IdempotentRecord;
}

/**
 * Where a days runtime keeps committed actors, named bindings and queued detached messages. The runtime is its
 * only writer and calls it synchronously, so a write is atomic as long as the store applies it whole.
 */
export interface DaysStore {
  /**
   * A random id the store took when it was made, and keeps for its life. The idempotency keys of its runs' requests
   * include it, so runs of two stores never send the same key. A fork takes a new one.
   */
  readonly identity: string;
  actor(id: string): StoredActor | undefined;
  /** The id bound to `key` among the actors of `type`. */
  named(type: string, key: string): string | undefined;
  /** An id no actor of this store has had. */
  newId(): string;
  /** Stores a new actor at version 0, bound to `key` when given, and keeps `reply` in the journal with it. */
  create(id: string, actor: Omit<StoredActor, "version">, key: string | null, reply?: JournalReply): void;
  /** Applies `write` whole and answers the sequences of the messages it queued, in send order. */
  write(write: StoreWrite): readonly number[];
  /** Queued messages by due time, then sequence. */
  pending(): readonly Delivery[];
  /** The journaled answer of the call or spawn at `key`. */
  replied(key: string): JournalReply | undefined;
  /** The `runIdempotently()` answer kept for `key` on `action` of `actor`, expired or not. */
  remembered(actor: string, action: string, key: string): IdempotentRecord | undefined;
  /** The start states of actions that began under a journal key and never ended: a process stopped during them. */
  unfinished(): readonly JournalEntry[];
  /** The timers in the actors' state fields, by due time. A store keeps them in step with every commit. */
  timers(): readonly StoredTimer[];
  /** A copy whose writes leave this store unchanged. Stores that cannot copy themselves throw. */
  fork(): DaysStore;
  close(): void;
}

const namedKey = (type: string, key: string): string => `${type}\0${key}`;

export const byDueTime = (left: Delivery, right: Delivery): number => left.dueAt - right.dueAt || left.sequence - right.sequence;

/** The timer index changes a commit of `fields` makes: a field that holds a timer is set, any other is cleared. */
export const timerChanges = (actor: string, fields: StateData): { set: StoredTimer[]; clear: string[] } => {
  const set: StoredTimer[] = [];
  const clear: string[] = [];
  for (const [field, value] of Object.entries(fields)) {
    if (isTimer(value)) set.push({ actor, field, at: value.at });
    else clear.push(field);
  }
  return { set, clear };
};

const timerKey = (actor: string, field: string): string => `${actor}\0${field}`;

const rememberedKey = (actor: string, action: string, key: string): string => `${actor}\0${action}\0${key}`;

/** Whether journal key `key` is `run` or under it. */
export const underRun = (key: string, run: string): boolean => key === run || key.startsWith(`${run}/`);

/** Keeps everything in this process's memory: nothing survives it. The default store, and the one tests fork. */
export class MemoryStore implements DaysStore {
  #actors: Map<string, StoredActor>;
  #named: Map<string, string>;
  #pending: readonly Delivery[];
  #timers: Map<string, StoredTimer>;
  #entries: Map<string, JournalEntry>;
  #replies: Map<string, JournalReply>;
  #remembered: Map<string, IdempotentRecord>;
  #nextId: number;
  #nextSequence: number;
  readonly identity = crypto.randomUUID();

  constructor() {
    this.#timers = new Map();
    this.#entries = new Map();
    this.#replies = new Map();
    this.#remembered = new Map();
    this.#actors = new Map();
    this.#named = new Map();
    this.#pending = [];
    this.#nextId = 1;
    this.#nextSequence = 0;
  }

  actor(id: string): StoredActor | undefined {
    return this.#actors.get(id);
  }

  named(type: string, key: string): string | undefined {
    return this.#named.get(namedKey(type, key));
  }

  newId(): string {
    return `actor_${this.#nextId++}`;
  }

  create(id: string, actor: Omit<StoredActor, "version">, key: string | null, reply?: JournalReply): void {
    if (reply) this.#replies.set(reply.key, reply);
    this.#actors.set(id, { ...actor, version: 0 });
    if (key !== null) this.#named.set(namedKey(actor.type, key), id);
    this.#indexTimers(id, actor.snapshot);
  }

  write({ commit, send = [], settle, begin, finish, forget, remember }: StoreWrite): readonly number[] {
    if (commit) {
      const stored = this.#actors.get(commit.actor);
      if (!stored) throw new ActorRuntimeError(`Cannot commit unknown actor ${commit.actor}`);
      this.#actors.set(commit.actor, { ...stored, snapshot: { ...stored.snapshot, ...commit.changed }, version: commit.version });
      this.#indexTimers(commit.actor, commit.changed);
    }
    if (begin) this.#entries.set(begin.key, begin);
    if (finish) {
      this.#entries.delete(finish.key);
      if (finish.reply) this.#replies.set(finish.key, finish.reply);
    }
    if (forget !== undefined) {
      for (const map of [this.#entries, this.#replies]) for (const key of [...map.keys()]) if (underRun(key, forget)) map.delete(key);
    }
    if (remember) {
      const now = Date.now();
      for (const [key, record] of this.#remembered) if (record.expiresAt <= now) this.#remembered.delete(key);
      this.#remembered.set(rememberedKey(remember.actor, remember.action, remember.key), remember);
    }
    const queued = send.map((message) => ({ ...message, sequence: this.#nextSequence++ }));
    const kept = settle === undefined ? this.#pending : this.#pending.filter((message) => message.sequence !== settle);
    this.#pending = queued.length === 0 ? kept : [...kept, ...queued].sort(byDueTime);
    return queued.map((message) => message.sequence);
  }

  pending(): readonly Delivery[] {
    return this.#pending;
  }

  timers(): readonly StoredTimer[] {
    return [...this.#timers.values()].sort((left, right) => left.at - right.at);
  }

  replied(key: string): JournalReply | undefined {
    return this.#replies.get(key);
  }

  remembered(actor: string, action: string, key: string): IdempotentRecord | undefined {
    return this.#remembered.get(rememberedKey(actor, action, key));
  }

  unfinished(): readonly JournalEntry[] {
    return [...this.#entries.values()];
  }

  fork(): DaysStore {
    const copy = new MemoryStore();
    // Entries are never mutated, so copies of the maps are enough.
    copy.#actors = new Map(this.#actors);
    copy.#named = new Map(this.#named);
    copy.#pending = this.#pending;
    copy.#timers = new Map(this.#timers);
    copy.#entries = new Map(this.#entries);
    copy.#replies = new Map(this.#replies);
    copy.#remembered = new Map(this.#remembered);
    copy.#nextId = this.#nextId;
    copy.#nextSequence = this.#nextSequence;
    return copy;
  }

  close(): void {}

  #indexTimers(actor: string, fields: StateData): void {
    const { set, clear } = timerChanges(actor, fields);
    for (const field of clear) this.#timers.delete(timerKey(actor, field));
    for (const timer of set) this.#timers.set(timerKey(actor, timer.field), timer);
  }
}
