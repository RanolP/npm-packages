import { Actor, ActorIdempotencyKeyError } from "@mekakucity/actors";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { DaysRuntime } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";
import { Ledger, SelfSender } from "./conformance/actors.js";
import { Counter } from "./fixtures/counter.js";

const entries = ["./fixtures/counter.ts", "./conformance/actors.ts"].map((path) => fileURLToPath(new URL(path, import.meta.url)));
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const start = (file: string) => DaysRuntime.start({ entries, store: SqliteStore.open(file) });

test("a runtime on the same file continues where the previous one stopped", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "days-sqlite-")), "state.db");

  {
    await using runtime = await start(file);
    await runtime.run(async () => {
      const counter = await Actor.ofNamed(Counter, "kept").orSpawn(() => ({ start: 10 }));
      expect(await counter.add(5)).toBe(15);
      await counter.addThenFail(100).catch(() => {});
      await Actor.spawn(Counter, { start: 1 });
    });
  }

  await using runtime = await start(file);
  await runtime.run(async () => {
    const counter = await Actor.ofNamed(Counter, "kept").orThrow();
    // The committed state comes back and the failed action's write does not.
    expect(await counter.add(1)).toBe(16);
    // New ids do not reuse the ids of actors the previous runtime made.
    const fresh = await Actor.spawn(Counter, { start: 0 });
    expect(fresh.id).not.toBe(counter.id);
    expect(await fresh.add(2)).toBe(2);
    expect(await counter.add(0)).toBe(16);
  });
});

test("an idempotency key kept before a restart answers after it, without running again", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "days-sqlite-")), "state.db");

  {
    await using runtime = await start(file);
    await runtime.run(async () => {
      const ledger = await Actor.ofNamed(Ledger, "l").orSpawn(() => ({}));
      expect(await ledger.add.runIdempotently({ key: "a" }, 3)).toBe(3);
    });
  }

  await using runtime = await start(file);
  await runtime.run(async () => {
    const ledger = await Actor.ofNamed(Ledger, "l").orThrow();
    expect(await ledger.add.runIdempotently({ key: "a" }, 3)).toBe(3);
    await expect(ledger.add.runIdempotently({ key: "a" }, 4)).rejects.toBeInstanceOf(ActorIdempotencyKeyError);
    expect(await ledger.read()).toEqual({ total: 3, runs: 1 });
  });
});

test("a timer stored before a restart runs after it, once", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "days-sqlite-")), "state.db");

  // The timer is due long after the first runtime stops, however slow the machine.
  const due = Date.now() + 2_000;
  {
    await using runtime = await start(file);
    // Detached messages go out when the root that sent them returns.
    await runtime.run(async () => (await Actor.ofNamed(SelfSender, "s").orSpawn(() => ({}))).ringLate(2_000));
    // "early" ran in this runtime; the timer for "late" is still pending when it stops.
    await vi.waitFor(() => runtime.run(async () => {
      expect((await (await Actor.ofNamed(SelfSender, "s").orThrow()).read()).order).toEqual(["early"]);
    }), { timeout: 1_500, interval: 25 });
  }
  expect(Date.now()).toBeLessThan(due);

  {
    await using runtime = await start(file);
    await vi.waitFor(() => runtime.run(async () => {
      expect((await (await Actor.ofNamed(SelfSender, "s").orThrow()).read()).order).toEqual(["early", "late"]);
    }), { timeout: 10_000, interval: 25 });
  }

  await using runtime = await start(file);
  await settle(200);
  await runtime.run(async () => {
    const sender = await Actor.ofNamed(SelfSender, "s").orThrow();
    expect((await sender.read()).order).toEqual(["early", "late"]);
  });
}, 20_000);

test("messages a committed action sent survive a stop before their root ends", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "days-sqlite-")), "state.db");

  {
    await using runtime = await start(file);
    const { promise: sent, resolve } = Promise.withResolvers<void>();
    // The root never ends, as when the process stops while it runs.
    void runtime.run(async () => {
      await (await Actor.ofNamed(SelfSender, "s").orSpawn(() => ({}))).sendBoth();
      resolve();
      await new Promise(() => {});
    });
    await sent;
    await settle(50);
    // Its messages wait for the root to end.
    await runtime.run(async () => {
      expect((await (await Actor.ofNamed(SelfSender, "s").orThrow()).read()).order).toEqual([]);
    });
  }

  await using runtime = await start(file);
  await settle(400);
  await runtime.run(async () => {
    expect((await (await Actor.ofNamed(SelfSender, "s").orThrow()).read()).order).toEqual(["early", "late"]);
  });
});

test("a delivery the process stopped during runs again without repeating what it finished", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "days-sqlite-")), "state.db");
  const until = Date.now() + 1500;

  {
    await using runtime = await start(file);
    await runtime.run(async () => {
      const other = await Actor.ofNamed(Counter, "other").orSpawn(() => ({ start: 0 }));
      const relay = await Actor.ofNamed(Counter, "relay").orSpawn(() => ({ start: 0 }));
      relay.relay.runDetached(other, until);
    });
    // The delivery commits both its segments, and the runtime stops while it waits.
    await settle(300);
  }

  await settle(until - Date.now() + 50);
  await using runtime = await start(file);
  await settle(300);
  await runtime.run(async () => {
    // The rerun starts from the state before the delivery, and `other` added 5 once.
    expect(await (await Actor.ofNamed(Counter, "relay").orThrow()).add(0)).toBe(11);
    expect(await (await Actor.ofNamed(Counter, "other").orThrow()).add(0)).toBe(5);
  });
});

test("one store at a time opens a file", () => {
  const file = join(mkdtempSync(join(tmpdir(), "days-sqlite-")), "state.db");
  const first = SqliteStore.open(file);
  expect(() => SqliteStore.open(file)).toThrow(`Another days store has ${file} open`);
  first.close();
  SqliteStore.open(file).close();
});
