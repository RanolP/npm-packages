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

/** What one {@link DaysStore.write} changes, all or nothing. */
export interface StoreWrite {
  /** An actor's commit: the state fields that changed, and the version they make. */
  readonly commit?: { readonly actor: string; readonly changed: StateData; readonly version: number };
  /** Detached messages to queue. */
  readonly send?: readonly Detached[];
  /** A queued message that was delivered or dropped. Settling a message that is not queued does nothing. */
  readonly settle?: number;
}

/**
 * Where a days runtime keeps committed actors, named bindings and queued detached messages. The runtime is its
 * only writer and calls it synchronously, so a write is atomic as long as the store applies it whole.
 */
export interface DaysStore {
  actor(id: string): StoredActor | undefined;
  /** The id bound to `key` among the actors of `type`. */
  named(type: string, key: string): string | undefined;
  /** An id no actor of this store has had. */
  newId(): string;
  /** Stores a new actor at version 0, bound to `key` when given. */
  create(id: string, actor: Omit<StoredActor, "version">, key: string | null): void;
  /** Applies `write` whole and answers the sequences of the messages it queued, in send order. */
  write(write: StoreWrite): readonly number[];
  /** Queued messages by due time, then sequence. */
  pending(): readonly Delivery[];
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

/** Keeps everything in this process's memory: nothing survives it. The default store, and the one tests fork. */
export class MemoryStore implements DaysStore {
  #actors: Map<string, StoredActor>;
  #named: Map<string, string>;
  #pending: readonly Delivery[];
  #timers: Map<string, StoredTimer>;
  #nextId: number;
  #nextSequence: number;

  constructor() {
    this.#timers = new Map();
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

  create(id: string, actor: Omit<StoredActor, "version">, key: string | null): void {
    this.#actors.set(id, { ...actor, version: 0 });
    if (key !== null) this.#named.set(namedKey(actor.type, key), id);
    this.#indexTimers(id, actor.snapshot);
  }

  write({ commit, send = [], settle }: StoreWrite): readonly number[] {
    if (commit) {
      const stored = this.#actors.get(commit.actor);
      if (!stored) throw new ActorRuntimeError(`Cannot commit unknown actor ${commit.actor}`);
      this.#actors.set(commit.actor, { ...stored, snapshot: { ...stored.snapshot, ...commit.changed }, version: commit.version });
      this.#indexTimers(commit.actor, commit.changed);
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

  fork(): DaysStore {
    const copy = new MemoryStore();
    // Entries are never mutated, so copies of the maps are enough.
    copy.#actors = new Map(this.#actors);
    copy.#named = new Map(this.#named);
    copy.#pending = this.#pending;
    copy.#timers = new Map(this.#timers);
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
