import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";

// Node 24 has these; the @types/node this package builds with predates them, and binds no booleans.
type ReturnArrays = { setReturnArrays(enabled: boolean): void };
type SnapshotDatabase = DatabaseSync & { serialize(): Uint8Array; deserialize(data: Uint8Array): void };

const open = () => {
  const db = new DatabaseSync(":memory:") as SnapshotDatabase;
  db.exec(`
    CREATE TABLE owner (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE pet (id INTEGER PRIMARY KEY, owner INTEGER REFERENCES owner (id), photo BLOB, weight);
  `);
  return db;
};

test("node:sqlite runs statements with Node's parameters and results", () => {
  const db = open();
  expect(db.prepare("INSERT INTO owner (name) VALUES (?)").run("Ann")).toEqual({ changes: 1, lastInsertRowid: 1 });
  // Named parameters may leave out their prefix; the rest bind to the unnamed ones in order.
  db.prepare("INSERT INTO pet (owner, photo, weight) VALUES ($owner, ?, ?)").run({ owner: 1 }, new Uint8Array([0, 255]), 2n ** 40n);
  const select = db.prepare("SELECT name, photo, weight, typeof(?) AS number, typeof(?) AS boolean, ? AS missing FROM pet JOIN owner ON owner.id = pet.owner");
  const row = select.get(3, true as never, undefined as never);
  expect(row).toEqual({ name: "Ann", photo: new Uint8Array([0, 255]), weight: 2 ** 40, number: "real", boolean: "integer", missing: null });
  expect(Object.getPrototypeOf(row)).toBe(null);
  const statement = db.prepare("SELECT id, name FROM owner WHERE id > ?");
  expect(statement.get(5)).toBeUndefined();
  (statement as typeof statement & ReturnArrays).setReturnArrays(true);
  expect(statement.all(0)).toEqual([[1, "Ann"]]);
});

test("node:sqlite keeps Node's defaults: foreign keys on, no double-quoted strings, no unsafe integers", () => {
  const db = open();
  expect(() => db.prepare("INSERT INTO pet (owner) VALUES (?)").run(9)).toThrow("FOREIGN KEY constraint failed");
  expect(() => db.prepare(`SELECT "x"`)).toThrow("no such column");
  expect(() => db.prepare("SELECT ?").get({ missing: 1 })).toThrow("Unknown named parameter 'missing'");
  expect(() => db.prepare("SELECT ?").get(Symbol() as never)).toThrow("cannot be bound");
  expect(() => db.prepare("SELECT 9007199254740993").get()).toThrow("too large");
});

test("node:sqlite copies a database with serialize and deserialize", () => {
  const db = open();
  db.exec("INSERT INTO owner (name) VALUES ('Ann')");
  const snapshot = db.serialize();
  db.exec("DELETE FROM owner");
  const copy = new DatabaseSync(":memory:") as SnapshotDatabase;
  copy.deserialize(snapshot);
  expect(copy.prepare("SELECT name FROM owner").all()).toEqual([{ name: "Ann" }]);
  db.close();
  expect(db.isOpen).toBe(false);
  expect(() => db.exec("SELECT 1")).toThrow("database is not open");
});
