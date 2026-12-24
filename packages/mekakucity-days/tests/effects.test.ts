import { Actor } from "@mekakucity/actors";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, expect, test, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { DaysRuntime, type DaysRuntimeOptions } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";
import { Caller } from "./fixtures/effects.js";

const entries = [fileURLToPath(new URL("./fixtures/effects.ts", import.meta.url))];
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const start = (file: string, options: Pick<DaysRuntimeOptions, "fetchRetry"> = {}) =>
  DaysRuntime.start({ entries, store: SqliteStore.open(file), replayCheck: true, ...options });
const freshFile = () => join(mkdtempSync(join(tmpdir(), "days-effects-")), "state.db");

// Runs and restarts take their time on a loaded machine; every wait below is for what the test can see.
vi.setConfig({ testTimeout: 30_000 });
const eventually = <Result>(check: () => Result | Promise<Result>) => vi.waitFor(check, { timeout: 15_000, interval: 25 });

/** The journal rows of `file` whose call is `call`, read beside the runtime that holds it. */
const journaled = (file: string, call: string): number => {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    return (database.prepare("SELECT count(*) AS count FROM journal_replies WHERE call = ?").get(call) as { count: number }).count;
  } finally {
    database.close();
  }
};

/** Requests the server got, each answered with its own number unless `failures` says how it fails. */
const received: { headers: IncomingHttpHeaders; body: string; at: number }[] = [];
/** How the next requests fail, one each: a connection reset, or a 503 that asks to retry after a second. */
const failures: ("reset" | "busy")[] = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk: Buffer) => (body += chunk.toString()));
  request.on("end", async () => {
    received.push({ headers: request.headers, body, at: Date.now() });
    if (request.url === "/slow") await settle(400);
    const failure = failures.shift();
    if (failure === "reset") return void request.socket.destroy();
    if (failure === "busy") response.writeHead(503, { "retry-after": "1" });
    else response.setHeader("content-type", "application/json");
    // `/big` pads its answer past what a journal record keeps inline.
    response.end(JSON.stringify({ request: received.length, ...(request.url === "/big" ? { pad: "x".repeat(100_000) } : {}) }));
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  received.length = 0;
  failures.length = 0;
});

const keys = () => received.map(({ headers }) => headers["idempotency-key"]);

/** What the caller named `name` saw, once it saw something. */
const seenBy = (runtime: DaysRuntime, name: string) => eventually(async () => {
  const seen = await runtime.run(async () => (await Actor.ofNamed(Caller, name).orThrow()).read());
  expect(seen).not.toEqual([]);
  return seen;
});

/** Delivers one `postThenWait` to a fresh caller that returns at once, and answers what the caller saw. */
const deliver = async (runtime: DaysRuntime, name: string) => {
  await runtime.run(async () => (await Actor.ofNamed(Caller, name).orSpawn(() => ({}))).postThenWait.runDetached(url, 0));
  return seenBy(runtime, name);
};

test("a timer's retry sends its request again with the idempotency key of the first attempt", async () => {
  await using runtime = await start(freshFile());
  await runtime.run(async () => (await Actor.ofNamed(Caller, "flaky").orSpawn(() => ({}))).ringFlaky(url));
  await eventually(() => expect(received).toHaveLength(2));
  const [first, retry] = received.map(({ headers }) => headers["idempotency-key"]);
  expect(first).toMatch(/^[0-9a-f]{64}$/);
  expect(retry).toBe(first);
  // The retry is a fresh attempt: it reads the clock again and gets the server's new answer.
  const [seen] = await seenBy(runtime, "flaky");
  expect(seen!.answer).toEqual({ request: 2 });
});

test("a delivery the process stopped during replays its request and the values it read, without sending again", async () => {
  const file = freshFile();
  const until = Date.now() + 3_000;

  {
    await using runtime = await start(file);
    await runtime.run(async () => {
      const caller = await Actor.ofNamed(Caller, "replayed").orSpawn(() => ({}));
      caller.postThenWait.runDetached(url, until);
    });
    // The response is journaled, and the runtime stops while the delivery waits.
    await eventually(() => expect(journaled(file, "effect:fetch")).toBe(1));
  }
  expect(received).toHaveLength(1);

  await settle(until - Date.now() + 50);
  await using runtime = await start(file);
  // The rerun read the same clock and random values the server got, and the answer it gave the first run.
  expect(await seenBy(runtime, "replayed")).toEqual([{ ...JSON.parse(received[0]!.body), answer: { request: 1 } }]);
  expect(received).toHaveLength(1);
});

test("the requests of two stores' runs carry different idempotency keys, though the runs are alike", async () => {
  for (const file of [freshFile(), freshFile()]) {
    await using runtime = await start(file);
    await deliver(runtime, "twin");
  }
  expect(received).toHaveLength(2);
  expect(new Set(keys()).size).toBe(2);
});

test("two firings of a timer field due at the same time carry different idempotency keys", async () => {
  await using runtime = await start(freshFile());
  const at = Date.now();
  for (const count of [1, 2]) {
    await runtime.run(async () => (await Actor.ofNamed(Caller, "twice").orSpawn(() => ({}))).ringAt(url, at));
    await eventually(() => expect(received).toHaveLength(count));
  }
  expect(new Set(keys()).size).toBe(2);
});

/** Delivers one `request` to a fresh caller, and answers what it got. */
const request = async (runtime: DaysRuntime, name: string, init: { method: string; headers?: Record<string, string> }) => {
  await runtime.run(async () => (await Actor.ofNamed(Caller, name).orSpawn(() => ({}))).request.runDetached(url, init));
  return eventually(() => runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, name).orThrow();
    await Actor.refreshValues(caller);
    expect(caller.outcomes).not.toEqual([]);
    return caller.outcomes;
  }));
};

test("a run's fetch sends a request that got no response again, with the same key, when that is safe", async () => {
  await using runtime = await start(freshFile());
  failures.push("reset", "reset");
  expect(await request(runtime, "reset-get", { method: "GET" })).toEqual([200]);
  expect(received).toHaveLength(3);
  expect(new Set(keys()).size).toBe(1);

  // The app's own key says the server acts on the request once.
  received.length = 0;
  failures.push("reset");
  expect(await request(runtime, "reset-keyed", { method: "POST", headers: { "idempotency-key": "app-key" } })).toEqual([200]);
  expect(keys()).toEqual(["app-key", "app-key"]);
});

test("a run's fetch hands a POST that got no response to the action, as the server may have acted on it", async () => {
  await using runtime = await start(freshFile());
  failures.push("reset");
  expect(await request(runtime, "reset-post", { method: "POST" })).toEqual(["TypeError"]);
  expect(received).toHaveLength(1);
});

test("a run's fetch retries the statuses it is told to, after the wait retry-after asks for", async () => {
  await using runtime = await start(freshFile(), { fetchRetry: { statuses: [503] } });
  failures.push("busy");
  const seen = await deliver(runtime, "busy");
  expect(received).toHaveLength(2);
  expect(new Set(keys()).size).toBe(1);
  expect(received[1]!.at - received[0]!.at).toBeGreaterThanOrEqual(1_000);
  expect(seen.map(({ answer }) => answer)).toEqual([{ request: 2 }]);
});

test("a run's fetch hands a failing status to the action unless it is told to retry it", async () => {
  await using runtime = await start(freshFile());
  failures.push("busy");
  const seen = await deliver(runtime, "not-retried");
  expect(received).toHaveLength(1);
  expect(seen.map(({ answer }) => answer)).toEqual([{ request: 1 }]);
});

test("each delivery starts in a fresh isolate, and a direct call keeps the isolate it finds", async () => {
  await using runtime = await start(freshFile());
  await runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "fresh").orSpawn(() => ({}));
    await caller.countRuns();
    await caller.countRuns();
    caller.countRuns.runDetached();
    caller.countRuns.runDetached();
  });
  await eventually(() => runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "fresh").orThrow();
    await Actor.refreshValues(caller);
    expect(caller.counted).toEqual([1, 2, 1, 1]);
  }));
});

test("every isolate evaluates the actor modules with the same clock and Math.random values, and live crypto", async () => {
  await using runtime = await start(freshFile());
  const [first, second] = await runtime.run(async () => {
    const callers = await Promise.all(["a", "b"].map((name) => Actor.ofNamed(Caller, `loaded-${name}`).orSpawn(() => ({}))));
    return Promise.all(callers.map((caller) => caller.loaded()));
  });
  expect({ ...second, nonce: undefined }).toEqual({ ...first, nonce: undefined });
  // A crypto value is a secret's source; no seed in the bundle gives it away.
  expect(second!.nonce).not.toBe(first!.nonce);
  // Values read in an action are live.
  await runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "loaded-a").orThrow();
    caller.postThenWait.runDetached(url, 0);
  });
  const seen = await seenBy(runtime, "loaded-a");
  expect(seen[0]!.nonce).not.toBe(first!.nonce);
});

test("weak references and finalization registries made in a run behave as the built-in ones", async () => {
  await using runtime = await start(freshFile());
  await runtime.run(async () => (await Actor.ofNamed(Caller, "weak").orSpawn(() => ({}))).recordHoldWeakly.runDetached());
  await eventually(() => runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "weak").orThrow();
    await Actor.refreshValues(caller);
    expect(caller.weakly).toBe(true);
  }));
});

test("a rerun replays a response body too long for its record from the journal row kept beside it", async () => {
  const file = freshFile();
  const until = Date.now() + 3_000;
  {
    await using runtime = await start(file);
    await runtime.run(async () => (await Actor.ofNamed(Caller, "big").orSpawn(() => ({}))).postThenWait.runDetached(`${url}big`, until));
    await eventually(() => expect(journaled(file, "effect:fetch")).toBe(1));
  }
  const database = new DatabaseSync(file, { readOnly: true });
  const rows = database.prepare("SELECT call, length(value) AS size FROM journal_replies ORDER BY key").all();
  database.close();
  expect(rows).toEqual(expect.arrayContaining([
    { call: "body", size: expect.any(Number) },
    { call: "effect:fetch", size: expect.any(Number) },
  ]));
  const size = (call: string) => (rows.find((row) => row.call === call) as { size: number }).size;
  expect(size("body")).toBeGreaterThan(100_000);
  expect(size("effect:fetch")).toBeLessThan(2_000);

  await settle(until - Date.now() + 50);
  await using runtime = await start(file);
  const seen = await seenBy(runtime, "big");
  expect(received).toHaveLength(1);
  expect(seen).toEqual([{ ...JSON.parse(received[0]!.body), answer: { request: 1, pad: "x".repeat(100_000) } }]);
});

test("a rerun fires its timers and resolves its requests in the order the first run saw them complete", async () => {
  const file = freshFile();
  const until = Date.now() + 3_000;
  const winners = async (runtime: DaysRuntime) => runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "race").orThrow();
    await Actor.refreshValues(caller);
    return caller.winners;
  });
  {
    await using runtime = await start(file);
    await runtime.run(async () => (await Actor.ofNamed(Caller, "race").orSpawn(() => ({}))).raceThenWait.runDetached(`${url}slow`, until));
    // The timer wins and the request finishes; the runtime stops while the delivery waits.
    await eventually(() => expect([journaled(file, "effect:timer"), journaled(file, "effect:fetch")]).toEqual([1, 1]));
    expect(await winners(runtime)).toEqual([]);
  }

  await settle(until - Date.now() + 50);
  await using runtime = await start(file);
  // Replayed at once, the request would beat the 100 ms timer; the rerun keeps the first run's order.
  await eventually(async () => expect(await winners(runtime)).toEqual(["timer"]));
  expect(received).toHaveLength(1);
});

test("the replay check fails a run whose rerun would differ, and passes the runs that replay alike", async () => {
  const runtime = await start(freshFile());
  await runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "keys").orSpawn(() => ({}));
    caller.postThenWait.runDetached(url, 0);
    caller.makeKey.runDetached();
  });
  await seenBy(runtime, "keys");
  await eventually(() => runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "keys").orThrow();
    await Actor.refreshValues(caller);
    expect(caller.key).not.toBeNull();
  }));
  // An action call waits in the mailbox behind the check of the last delivery.
  await runtime.run(async () => (await Actor.ofNamed(Caller, "keys").orThrow()).read());
  // The rerun of the post replayed its request instead of sending it again.
  expect(received).toHaveLength(1);
  await expect(runtime[Symbol.asyncDispose]()).rejects.toThrow(
    "The rerun of days/test/Caller.makeKey on actor_1 differs from its first run: it sent a commit of key (return) with other values than the first run's",
  );
});
