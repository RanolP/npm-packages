import { describe, expect, test } from "vitest";
import { Outbox } from "../src/outbox.js";

/**
 * Models a SQLite-backed synchronous kv store: a list cursor abandoned before it is exhausted keeps the sqlite statement
 * open, and the next write fails with "database is locked".
 */
const kvWithCursorLock = () => {
  const data = new Map<string, unknown>();
  let abandoned = 0;
  return {
    kv: {
      get: (key: string) => data.get(key),
      put: (key: string, value: unknown) => void data.set(key, value),
      delete: (key: string) => {
        if (abandoned > 0) throw new Error("storage.delete: database is locked");
        return data.delete(key);
      },
      list: ({ prefix = "", limit }: { prefix?: string; limit?: number } = {}) => {
        const rows = [...data].filter(([key]) => key.startsWith(prefix)).slice(0, limit);
        let index = 0;
        let settled = false;
        const iterator = {
          next: (): IteratorResult<[string, unknown]> => {
            if (index < rows.length) return { done: false, value: rows[index++]! };
            settled = true;
            return { done: true, value: undefined };
          },
          return: (): IteratorResult<[string, unknown]> => {
            if (!settled) abandoned += 1;
            return { done: true, value: undefined };
          },
          [Symbol.iterator]: () => iterator,
        };
        return iterator;
      },
    },
    abandoned: () => abandoned,
  };
};

describe("Outbox", () => {
  // Regression: first() returned from inside a for-of over kv.list, abandoning the cursor; the
  // following remove() threw "database is locked" and the delivery pass died with its waiters unsettled.
  test("first() exhausts its list cursor so the next remove() is not locked out", () => {
    const { kv, abandoned } = kvWithCursorLock();
    const outbox = new Outbox(kv as never);
    outbox.append([{ kind: "release", target: "a", holder: "h" }]);

    const first = outbox.first();
    expect(first?.seq).toBe(1);
    expect(abandoned()).toBe(0);
    expect(() => outbox.remove(first!.key)).not.toThrow();
    expect(outbox.first()).toBeUndefined();
  });
});
