import { ActorRuntimeError, type ActorDescriptor } from "@mekakucity/actors";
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
  /** A copy whose writes leave this store unchanged. Stores that cannot copy themselves throw. */
  fork(): DaysStore;
  close(): void;
}

const namedKey = (type: string, key: string): string => `${type}\0${key}`;

export const byDueTime = (left: Delivery, right: Delivery): number => left.dueAt - right.dueAt || left.sequence - right.sequence;

/** Keeps everything in this process's memory: nothing survives it. The default store, and the one tests fork. */
export class MemoryStore implements DaysStore {
  #actors: Map<string, StoredActor>;
  #named: Map<string, string>;
  #pending: readonly Delivery[];
  #nextId: number;
  #nextSequence: number;

  constructor() {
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
  }

  write({ commit, send = [], settle }: StoreWrite): readonly number[] {
    if (commit) {
      const stored = this.#actors.get(commit.actor);
      if (!stored) throw new ActorRuntimeError(`Cannot commit unknown actor ${commit.actor}`);
      this.#actors.set(commit.actor, { ...stored, snapshot: { ...stored.snapshot, ...commit.changed }, version: commit.version });
    }
    const queued = send.map((message) => ({ ...message, sequence: this.#nextSequence++ }));
    const kept = settle === undefined ? this.#pending : this.#pending.filter((message) => message.sequence !== settle);
    this.#pending = queued.length === 0 ? kept : [...kept, ...queued].sort(byDueTime);
    return queued.map((message) => message.sequence);
  }

  pending(): readonly Delivery[] {
    return this.#pending;
  }

  fork(): DaysStore {
    const copy = new MemoryStore();
    // Entries are never mutated, so copies of the maps are enough.
    copy.#actors = new Map(this.#actors);
    copy.#named = new Map(this.#named);
    copy.#pending = this.#pending;
    copy.#nextId = this.#nextId;
    copy.#nextSequence = this.#nextSequence;
    return copy;
  }

  close(): void {}
}
