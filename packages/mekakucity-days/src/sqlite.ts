import { ActorRuntimeError } from "@mekakucity/actors";
import { DatabaseSync } from "node:sqlite";
import { SqlStore } from "./sql-store.js";

/**
 * A {@link SqlStore} on a SQLite file, so actors and queued messages survive the process.
 *
 * One store at a time may open a file, since it caches what it read. It holds an exclusive SQLite lock on
 * `<path>.lock` until closed; the lock lives in a separate file so that readers such as Litestream can still read
 * the database, and the operating system releases it when the process dies. The days host's app mode takes the
 * same lock, so the two never write one file at once.
 */
export class SqliteStore extends SqlStore {
  readonly #lock: DatabaseSync;

  private constructor(db: DatabaseSync, lock: DatabaseSync) {
    super(db);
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
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      return new SqliteStore(db, lock);
    } catch (error) {
      if (db?.isOpen) db.close();
      lock.close();
      throw error;
    }
  }

  override close(): void {
    super.close();
    if (this.#lock.isOpen) this.#lock.close();
  }
}
