import * as Actors from "@mekakucity/actors";
import { ActorRuntimeError } from "@mekakucity/actors";
import { DatabaseSync } from "node:sqlite";
import { decode, encode, errorClassesOf, type Encoded } from "./codec.js";
import type { StateData } from "./protocol.js";
import { timerChanges, type DaysStore, type Delivery, type StoredActor, type StoredTimer, type StoreWrite } from "./store.js";

const errorClasses = errorClassesOf(Actors);

const pack = (value: unknown): string => JSON.stringify(encode(value));
const unpack = (text: string): unknown => decode(JSON.parse(text) as Encoded, errorClasses);

const schema = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
  INSERT OR IGNORE INTO meta (key, value) VALUES ('next_id', 1);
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
`;

interface ActorRow { type: string; input: string; version: number }
interface FieldRow { key: string; value: string }
interface PendingRow { sequence: number; due_at: number; target_type: string; target_id: string; action: string; args: string }

/**
 * Keeps actors and queued detached messages in a SQLite file, so they survive the process. Every commit writes
 * only the fields that changed, in one transaction with the messages it queues. A message stays queued until
 * its delivery settles, so a message in flight when the process stops is delivered again after it restarts.
 *
 * One store at a time may open a file, since it caches what it read. It holds an exclusive SQLite lock on
 * `<path>.lock` until closed; the lock lives in a separate file so that readers such as Litestream can still read
 * the database, and the operating system releases it when the process dies.
 */
export class SqliteStore implements DaysStore {
  readonly #db: DatabaseSync;
  readonly #lock: DatabaseSync;
  readonly #actors = new Map<string, StoredActor>();
  #pending: readonly Delivery[] | undefined;
  #timers: readonly StoredTimer[] | undefined;

  private constructor(db: DatabaseSync, lock: DatabaseSync) {
    this.#db = db;
    this.#lock = lock;
  }

  /** Opens `path`, creating the file and its tables if needed. Throws if another store has it open. */
  static open(path: string): SqliteStore {
    const lock = new DatabaseSync(`${path}.lock`);
    try {
      lock.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
    } catch (cause) {
      lock.close();
      throw new ActorRuntimeError(`Another days store has ${path} open`, { cause });
    }
    try {
      const db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      db.exec(schema);
      return new SqliteStore(db, lock);
    } catch (error) {
      lock.close();
      throw error;
    }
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

  create(id: string, actor: Omit<StoredActor, "version">, key: string | null): void {
    this.#transaction(() => {
      this.#db.prepare("INSERT INTO actors (id, type, input, version) VALUES (?, ?, ?, 0)").run(id, actor.type, pack(actor.input));
      this.#writeFields(id, actor.snapshot);
      this.#indexTimers(id, actor.snapshot);
      if (key !== null) this.#db.prepare("INSERT OR REPLACE INTO named (type, key, id) VALUES (?, ?, ?)").run(actor.type, key, id);
    });
    this.#actors.set(id, { ...actor, version: 0 });
  }

  write({ commit, send = [], settle }: StoreWrite): readonly number[] {
    const stored = commit && this.actor(commit.actor);
    if (commit && !stored) throw new ActorRuntimeError(`Cannot commit unknown actor ${commit.actor}`);
    const sequences = this.#transaction(() => {
      if (commit) {
        this.#db.prepare("UPDATE actors SET version = ? WHERE id = ?").run(commit.version, commit.actor);
        this.#writeFields(commit.actor, commit.changed);
        this.#indexTimers(commit.actor, commit.changed);
      }
      if (settle !== undefined) this.#db.prepare("DELETE FROM pending WHERE sequence = ?").run(settle);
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

  fork(): DaysStore {
    throw new ActorRuntimeError("SqliteStore cannot fork: use MemoryStore for tests that fork");
  }

  close(): void {
    if (this.#db.isOpen) this.#db.close();
    if (this.#lock.isOpen) this.#lock.close();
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
