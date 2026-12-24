import * as Actors from "@mekakucity/actors";
import { ActorRuntimeError } from "@mekakucity/actors";
import { decode, encode, errorClassesOf, type Encoded } from "./codec.js";
import type { StateData } from "./protocol.js";
import {
  timerChanges,
  type DaysStore,
  type Delivery,
  type IdempotentRecord,
  type JournalEntry,
  type JournalReply,
  type StoredActor,
  type StoredTimer,
  type StoreWrite,
} from "./store.js";

const errorClasses = errorClassesOf(Actors);

const pack = (value: unknown): string => JSON.stringify(encode(value));
const unpack = (text: string): unknown => decode(JSON.parse(text) as Encoded, errorClasses);

const schema = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
  INSERT OR IGNORE INTO meta (key, value) VALUES ('next_id', 1);
  CREATE TABLE IF NOT EXISTS identity (id TEXT NOT NULL) STRICT;
  INSERT INTO identity (id) SELECT lower(hex(randomblob(16))) WHERE NOT EXISTS (SELECT 1 FROM identity);
  CREATE TABLE IF NOT EXISTS actors (id TEXT PRIMARY KEY, type TEXT NOT NULL, input TEXT NOT NULL, version INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS fields (
    actor TEXT NOT NULL REFERENCES actors (id), key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (actor, key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS named (type TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (type, key)) STRICT;
  CREATE TABLE IF NOT EXISTS pending (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, due_at INTEGER NOT NULL,
    target_type TEXT NOT NULL, target_id TEXT NOT NULL, action TEXT NOT NULL, args TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS pending_by_due ON pending (due_at, sequence);
  CREATE TABLE IF NOT EXISTS timers (actor TEXT NOT NULL, field TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (actor, field)) STRICT;
  CREATE TABLE IF NOT EXISTS journal_entries (key TEXT PRIMARY KEY, actor TEXT NOT NULL, snapshot TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS journal_replies (key TEXT PRIMARY KEY, call TEXT NOT NULL, value TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS idempotent (
    actor TEXT NOT NULL, action TEXT NOT NULL, key TEXT NOT NULL, args TEXT NOT NULL, value TEXT NOT NULL,
    expires_at INTEGER NOT NULL, PRIMARY KEY (actor, action, key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idempotent_by_expiry ON idempotent (expires_at);
`;

/** Deletes the rows of a run's journal, its own key and every key under it. */
const forgetRun = (table: string) => `DELETE FROM ${table} WHERE key = ?1 OR substr(key, 1, length(?1) + 1) = ?1 || '/'`;

interface ActorRow { type: string; input: string; version: number }
interface FieldRow { key: string; value: string }
interface PendingRow { sequence: number; due_at: number; target_type: string; target_id: string; action: string; args: string }

/** A SQLite connection, as `node:sqlite` and the days host's app isolates offer it. */
export interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: (string | number | null)[]): unknown;
    all(...params: (string | number | null)[]): unknown[];
    run(...params: (string | number | null)[]): unknown;
  };
  close(): void;
}

/**
 * Keeps actors and queued detached messages in a SQLite database, so they survive the process. Every commit writes
 * only the fields that changed, in one transaction with the messages it queues. A message stays queued until
 * its delivery settles, so a message in flight when the process stops is delivered again after it restarts.
 *
 * It caches what it read, so it must be the database's only writer. It creates its tables if needed, and closes
 * the connection when closed.
 */
export class SqlStore implements DaysStore {
  readonly #db: SqlDatabase;
  readonly #actors = new Map<string, StoredActor>();
  #pending: readonly Delivery[] | undefined;
  #timers: readonly StoredTimer[] | undefined;
  #closed = false;
  readonly identity: string;

  constructor(db: SqlDatabase) {
    this.#db = db;
    // One transaction: the schema is made whole or not at all, and waits for the disk once, not once per statement.
    this.#transaction(() => db.exec(schema));
    this.identity = (db.prepare("SELECT id FROM identity").get() as { id: string }).id;
  }

  actor(id: string): StoredActor | undefined {
    const cached = this.#actors.get(id);
    if (cached) return cached;
    const row = this.#db.prepare("SELECT type, input, version FROM actors WHERE id = ?").get(id) as ActorRow | undefined;
    if (!row) return undefined;
    const fields = this.#db.prepare("SELECT key, value FROM fields WHERE actor = ?").all(id) as unknown as FieldRow[];
    const snapshot: StateData = Object.fromEntries(fields.map((field) => [field.key, unpack(field.value)]));
    const actor: StoredActor = { type: row.type, input: unpack(row.input), snapshot, version: row.version };
    this.#actors.set(id, actor);
    return actor;
  }

  named(type: string, key: string): string | undefined {
    const row = this.#db.prepare("SELECT id FROM named WHERE type = ? AND key = ?").get(type, key) as { id: string } | undefined;
    return row?.id;
  }

  newId(): string {
    const row = this.#db.prepare("UPDATE meta SET value = value + 1 WHERE key = 'next_id' RETURNING value - 1 AS id").get() as { id: number };
    return `actor_${row.id}`;
  }

  create(id: string, actor: Omit<StoredActor, "version">, key: string | null, reply?: JournalReply): void {
    this.#transaction(() => {
      if (reply) this.#writeReply(reply);
      this.#db.prepare("INSERT INTO actors (id, type, input, version) VALUES (?, ?, ?, 0)").run(id, actor.type, pack(actor.input));
      this.#writeFields(id, actor.snapshot);
      this.#indexTimers(id, actor.snapshot);
      if (key !== null) this.#db.prepare("INSERT OR REPLACE INTO named (type, key, id) VALUES (?, ?, ?)").run(actor.type, key, id);
    });
    this.#actors.set(id, { ...actor, version: 0 });
  }

  write({ commit, send = [], settle, begin, finish, forget, remember }: StoreWrite): readonly number[] {
    const stored = commit && this.actor(commit.actor);
    if (commit && !stored) throw new ActorRuntimeError(`Cannot commit unknown actor ${commit.actor}`);
    const sequences = this.#transaction(() => {
      if (commit) {
        this.#db.prepare("UPDATE actors SET version = ? WHERE id = ?").run(commit.version, commit.actor);
        this.#writeFields(commit.actor, commit.changed);
        this.#indexTimers(commit.actor, commit.changed);
      }
      if (settle !== undefined) this.#db.prepare("DELETE FROM pending WHERE sequence = ?").run(settle);
      if (begin) {
        this.#db.prepare("INSERT OR REPLACE INTO journal_entries (key, actor, snapshot) VALUES (?, ?, ?)").run(begin.key, begin.actor, pack(begin.snapshot));
      }
      if (finish) {
        this.#db.prepare("DELETE FROM journal_entries WHERE key = ?").run(finish.key);
        if (finish.reply) this.#writeReply(finish.reply);
      }
      if (forget !== undefined) {
        this.#db.prepare(forgetRun("journal_entries")).run(forget);
        this.#db.prepare(forgetRun("journal_replies")).run(forget);
      }
      if (remember) {
        this.#db.prepare("DELETE FROM idempotent WHERE expires_at <= ?").run(Date.now());
        this.#db.prepare("INSERT OR REPLACE INTO idempotent (actor, action, key, args, value, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
          .run(remember.actor, remember.action, remember.key, remember.args, pack(remember.value), remember.expiresAt);
      }
      const insert = this.#db.prepare(
        "INSERT INTO pending (due_at, target_type, target_id, action, args) VALUES (?, ?, ?, ?, ?) RETURNING sequence",
      );
      return send.map((message) => {
        const row = insert.get(message.dueAt, message.target.type, message.target.id, message.action, pack(message.args)) as { sequence: number };
        return row.sequence;
      });
    });
    if (commit && stored) {
      this.#actors.set(commit.actor, { ...stored, snapshot: { ...stored.snapshot, ...commit.changed }, version: commit.version });
    }
    if (send.length > 0 || settle !== undefined) this.#pending = undefined;
    return sequences;
  }

  pending(): readonly Delivery[] {
    this.#pending ??= (this.#db.prepare("SELECT * FROM pending ORDER BY due_at, sequence").all() as unknown as PendingRow[]).map((row) => ({
      sequence: row.sequence,
      dueAt: row.due_at,
      target: { type: row.target_type, id: row.target_id },
      action: row.action,
      args: unpack(row.args) as unknown[],
    }));
    return this.#pending;
  }

  timers(): readonly StoredTimer[] {
    this.#timers ??= this.#db.prepare("SELECT actor, field, at FROM timers ORDER BY at").all() as unknown as StoredTimer[];
    return this.#timers;
  }

  replied(key: string): JournalReply | undefined {
    const row = this.#db.prepare("SELECT call, value FROM journal_replies WHERE key = ?").get(key) as { call: string; value: string } | undefined;
    return row && { key, call: row.call, value: unpack(row.value) };
  }

  remembered(actor: string, action: string, key: string): IdempotentRecord | undefined {
    const row = this.#db.prepare("SELECT args, value, expires_at FROM idempotent WHERE actor = ? AND action = ? AND key = ?")
      .get(actor, action, key) as { args: string; value: string; expires_at: number } | undefined;
    return row && { actor, action, key, args: row.args, value: unpack(row.value), expiresAt: row.expires_at };
  }

  unfinished(): readonly JournalEntry[] {
    const rows = this.#db.prepare("SELECT key, actor, snapshot FROM journal_entries").all() as { key: string; actor: string; snapshot: string }[];
    return rows.map((row) => ({ key: row.key, actor: row.actor, snapshot: unpack(row.snapshot) as StateData }));
  }

  fork(): DaysStore {
    throw new ActorRuntimeError("A SQLite store cannot fork: use MemoryStore for tests that fork");
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #writeReply(reply: JournalReply): void {
    this.#db.prepare("INSERT OR REPLACE INTO journal_replies (key, call, value) VALUES (?, ?, ?)").run(reply.key, reply.call, pack(reply.value));
  }

  #writeFields(actor: string, fields: StateData): void {
    const upsert = this.#db.prepare("INSERT OR REPLACE INTO fields (actor, key, value) VALUES (?, ?, ?)");
    for (const [key, value] of Object.entries(fields)) upsert.run(actor, key, pack(value));
  }

  #indexTimers(actor: string, fields: StateData): void {
    const { set, clear } = timerChanges(actor, fields);
    const remove = this.#db.prepare("DELETE FROM timers WHERE actor = ? AND field = ?");
    const upsert = this.#db.prepare("INSERT OR REPLACE INTO timers (actor, field, at) VALUES (?, ?, ?)");
    for (const field of clear) remove.run(actor, field);
    for (const timer of set) upsert.run(actor, timer.field, timer.at);
    if (set.length > 0 || clear.length > 0) this.#timers = undefined;
  }

  #transaction<Result>(work: () => Result): Result {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
