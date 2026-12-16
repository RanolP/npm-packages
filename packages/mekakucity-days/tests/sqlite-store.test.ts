import { Actor } from "@mekakucity/actors";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { DaysRuntime } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";
import { SelfSender } from "./conformance/actors.js";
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

test("a detached message queued before a restart is delivered after it, once", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "days-sqlite-")), "state.db");

  {
    await using runtime = await start(file);
    // Detached messages go out when the root that sent them returns.
    await runtime.run(async () => (await Actor.ofNamed(SelfSender, "s").orSpawn(() => ({}))).sendOrdered());
    await settle(50);
    await runtime.run(async () => {
      const sender = await Actor.ofNamed(SelfSender, "s").orThrow();
      // "early" ran in this runtime; "late" is still queued when it stops.
      expect((await sender.read()).order).toEqual(["early"]);
    });
  }

  {
    await using runtime = await start(file);
    await settle(400);
    await runtime.run(async () => {
      const sender = await Actor.ofNamed(SelfSender, "s").orThrow();
      expect((await sender.read()).order).toEqual(["early", "late"]);
    });
  }

  await using runtime = await start(file);
  await settle(200);
  await runtime.run(async () => {
    const sender = await Actor.ofNamed(SelfSender, "s").orThrow();
    expect((await sender.read()).order).toEqual(["early", "late"]);
  });
});

test("messages a committed action sent survive a stop before their root ends", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "days-sqlite-")), "state.db");

  {
    await using runtime = await start(file);
    const { promise: sent, resolve } = Promise.withResolvers<void>();
    // The root never ends, as when the process stops while it runs.
    void runtime.run(async () => {
      await (await Actor.ofNamed(SelfSender, "s").orSpawn(() => ({}))).sendOrdered();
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

test("one store at a time opens a file", () => {
  const file = join(mkdtempSync(join(tmpdir(), "days-sqlite-")), "state.db");
  const first = SqliteStore.open(file);
  expect(() => SqliteStore.open(file)).toThrow(`Another days store has ${file} open`);
  first.close();
  SqliteStore.open(file).close();
});
