// How one action's effect journal replays what an earlier run recorded, tested on the journal itself, in Node.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, expect, test } from "vitest";
import { EffectJournal, installEffects, outsideEffects, type EffectHost } from "../src/isolate/effects.js";
import type { EffectRecord } from "../src/protocol.js";

installEffects();

const sleep = (ms: number) => outsideEffects(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** Requests the server got. `/big` answers past what a record keeps inline; any other path, with its number. */
let hits = 0;
const server = createServer((request, response) => {
  hits++;
  response.end(request.url === "/big" ? "x".repeat(100_000) : `answer ${hits}`);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  hits = 0;
});

/**
 * A journal over `recorded`, as one run of an action sees it, keeping what it records. A rerun of a check with
 * `check`; `bodies` are the ones kept apart by position, which reach the journal `bodyDelay` ms after it asks.
 */
const journal = (recorded: readonly EffectRecord[], options: { check?: true; bodies?: ReadonlyMap<number, string>; bodyDelay?: number } = {}) => {
  const records: EffectRecord[] = [];
  const bodies = new Map(options.bodies);
  const mismatches: string[] = [];
  const host: EffectHost = {
    record: (record, apart) => {
      if (apart !== undefined) bodies.set(recorded.length + records.length, apart);
      records.push(record);
    },
    body: async (position) => {
      await sleep(options.bodyDelay ?? 0);
      return bodies.get(position)!;
    },
    mismatch: (detail) => void mismatches.push(detail),
  };
  const effects = new EffectJournal(
    { run: "r", path: "", recorded, retry: { retries: 0, network: false, statuses: [] }, ...(options.check ? { check: true } : {}) },
    host,
  );
  return { effects, mismatches, bodies, recorded: () => [...recorded, ...records] };
};

test("a replayed request that is slow to read back its body still resolves before a timer that fired after it", async () => {
  const order = (run: ReturnType<typeof journal>) => run.effects.run(async () => {
    const seen: string[] = [];
    await Promise.all([
      fetch(`${url}big`).then(() => seen.push("fetch")),
      new Promise<void>((resolve) => setTimeout(resolve, 300)).then(() => seen.push("timer")),
    ]);
    return seen;
  });
  const first = journal([]);
  expect(await order(first)).toEqual(["fetch", "timer"]);
  first.effects.close();

  const rerun = journal(first.recorded(), { bodies: first.bodies, bodyDelay: 100 });
  expect(await order(rerun)).toEqual(["fetch", "timer"]);
  rerun.effects.close();
  expect(hits).toBe(1);
});

test("a run after a rerun that went its own way replays what that rerun saw", async () => {
  const action = (run: ReturnType<typeof journal>, path: string) => run.effects.run(async () => {
    const before = Math.random();
    const answer = await (await fetch(`${url}${path}`)).text();
    const after = Math.random();
    run.effects.flush();
    return { before, answer, after };
  });
  const first = journal([]);
  const firstSaw = await action(first, "a");
  first.effects.close();

  // The rerun asks for another request: it reads back the value before it, then runs for real.
  const rerun = journal(first.recorded());
  const rerunSaw = await action(rerun, "b");
  rerun.effects.close();
  expect(rerunSaw.before).toBe(firstSaw.before);
  expect(rerunSaw.answer).toBe("answer 2");

  const third = journal(rerun.recorded());
  expect(await action(third, "b")).toEqual(rerunSaw);
  third.effects.close();
  expect(hits).toBe(2);
});

test("a check's rerun fails on a timer the first run did not see fire, and ends once it differs", async () => {
  const fires = journal([], { check: true });
  await fires.effects.run(() => new Promise((resolve) => setTimeout(resolve, 10)));
  fires.effects.close();
  expect(fires.mismatches).toEqual(["its timer 0 fired, which the first run's did not"]);

  const differs = journal([{ kind: "values", values: [["random", 0.5]] }], { check: true });
  const started = Date.now();
  await differs.effects.run(async () => {
    Date.now();
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  });
  differs.effects.close();
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(differs.mismatches).toEqual(["it read a now value where the first run read a random one"]);
});

test("a run's fetch rejects input a request refuses, without sending it", async () => {
  const run = journal([]);
  const sent = run.effects.run(() => fetch("http://[bad"));
  await expect(sent).rejects.toThrow(TypeError);
  run.effects.close();
  expect(hits).toBe(0);
});
