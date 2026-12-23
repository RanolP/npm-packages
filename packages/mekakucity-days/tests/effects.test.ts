import { Actor } from "@mekakucity/actors";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, expect, test } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { DaysRuntime, type DaysRuntimeOptions } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";
import { Caller } from "./fixtures/effects.js";

const entries = [fileURLToPath(new URL("./fixtures/effects.ts", import.meta.url))];
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const start = (file: string, options: Pick<DaysRuntimeOptions, "fetchRetry"> = {}) =>
  DaysRuntime.start({ entries, store: SqliteStore.open(file), replayCheck: true, ...options });
const freshFile = () => join(mkdtempSync(join(tmpdir(), "days-effects-")), "state.db");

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

/** Delivers one `postThenWait` to a fresh caller that returns at once, and answers what the caller saw. */
const deliver = async (runtime: DaysRuntime, name: string, wait: number) => {
  await runtime.run(async () => (await Actor.ofNamed(Caller, name).orSpawn(() => ({}))).postThenWait.runDetached(url, 0));
  await settle(wait);
  return runtime.run(async () => (await Actor.ofNamed(Caller, name).orThrow()).read());
};

test("a timer's retry sends its request again with the idempotency key of the first attempt", async () => {
  await using runtime = await start(freshFile());
  await runtime.run(async () => (await Actor.ofNamed(Caller, "flaky").orSpawn(() => ({}))).ringFlaky(url));
  await settle(2_600);

  expect(received).toHaveLength(2);
  const [first, retry] = received.map(({ headers }) => headers["idempotency-key"]);
  expect(first).toMatch(/^[0-9a-f]{64}$/);
  expect(retry).toBe(first);
  // The retry is a fresh attempt: it reads the clock again and gets the server's new answer.
  await runtime.run(async () => {
    const [seen] = await (await Actor.ofNamed(Caller, "flaky").orThrow()).read();
    expect(seen!.answer).toEqual({ request: 2 });
  });
}, 20_000);

test("a delivery the process stopped during replays its request and the values it read, without sending again", async () => {
  const file = freshFile();
  const until = Date.now() + 1_500;

  {
    await using runtime = await start(file);
    await runtime.run(async () => {
      const caller = await Actor.ofNamed(Caller, "replayed").orSpawn(() => ({}));
      caller.postThenWait.runDetached(url, until);
    });
    // The request goes out, and the runtime stops while the delivery waits.
    await settle(300);
  }
  expect(received).toHaveLength(1);

  await settle(until - Date.now() + 50);
  await using runtime = await start(file);
  await settle(300);
  expect(received).toHaveLength(1);
  await runtime.run(async () => {
    const seen = await (await Actor.ofNamed(Caller, "replayed").orThrow()).read();
    // The rerun read the same clock and random values the server got, and the answer it gave the first run.
    expect(seen).toEqual([{ ...JSON.parse(received[0]!.body), answer: { request: 1 } }]);
  });
});

test("a run's fetch retries a request that got no response, with the same idempotency key", async () => {
  await using runtime = await start(freshFile());
  failures.push("reset", "reset");
  const seen = await deliver(runtime, "reset", 1_500);
  expect(received).toHaveLength(3);
  expect(new Set(keys()).size).toBe(1);
  expect(seen.map(({ answer }) => answer)).toEqual([{ request: 3 }]);
});

test("a run's fetch retries the statuses it is told to, after the wait retry-after asks for", async () => {
  await using runtime = await start(freshFile(), { fetchRetry: { statuses: [503] } });
  failures.push("busy");
  const seen = await deliver(runtime, "busy", 1_800);
  expect(received).toHaveLength(2);
  expect(new Set(keys()).size).toBe(1);
  expect(received[1]!.at - received[0]!.at).toBeGreaterThanOrEqual(1_000);
  expect(seen.map(({ answer }) => answer)).toEqual([{ request: 2 }]);
});

test("a run's fetch hands a failing status to the action unless it is told to retry it", async () => {
  await using runtime = await start(freshFile());
  failures.push("busy");
  const seen = await deliver(runtime, "not-retried", 1_500);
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
  await settle(500);
  await runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "fresh").orThrow();
    await Actor.refreshValues(caller);
    expect(caller.counted).toEqual([1, 2, 1, 1]);
  });
});

test("every isolate evaluates the actor modules with the same clock and random values", async () => {
  await using runtime = await start(freshFile());
  const [first, second] = await runtime.run(async () => {
    const callers = await Promise.all(["a", "b"].map((name) => Actor.ofNamed(Caller, `loaded-${name}`).orSpawn(() => ({}))));
    return Promise.all(callers.map((caller) => caller.loaded()));
  });
  expect(second).toEqual(first);
  // Values read in an action are live.
  await runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "loaded-a").orThrow();
    caller.postThenWait.runDetached(url, 0);
  });
  await settle(300);
  const seen = await runtime.run(async () => (await Actor.ofNamed(Caller, "loaded-a").orThrow()).read());
  expect(seen[0]!.nonce).not.toBe(first!.nonce);
});

test("weak references and finalization registries made in a run behave as the built-in ones", async () => {
  await using runtime = await start(freshFile());
  await runtime.run(async () => (await Actor.ofNamed(Caller, "weak").orSpawn(() => ({}))).recordHoldWeakly.runDetached());
  await settle(300);
  await runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "weak").orThrow();
    await Actor.refreshValues(caller);
    expect(caller.weakly).toBe(true);
  });
});

test("a rerun replays a response body too long for its record from the journal row kept beside it", async () => {
  const file = freshFile();
  const until = Date.now() + 1_500;
  {
    await using runtime = await start(file);
    await runtime.run(async () => (await Actor.ofNamed(Caller, "big").orSpawn(() => ({}))).postThenWait.runDetached(`${url}big`, until));
    await settle(300);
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
  await settle(300);
  expect(received).toHaveLength(1);
  const seen = await runtime.run(async () => (await Actor.ofNamed(Caller, "big").orThrow()).read());
  expect(seen).toEqual([{ ...JSON.parse(received[0]!.body), answer: { request: 1, pad: "x".repeat(100_000) } }]);
});

test("a rerun fires its timers and resolves its requests in the order the first run saw them complete", async () => {
  const file = freshFile();
  const until = Date.now() + 1_500;
  const winners = async (runtime: DaysRuntime) => runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "race").orThrow();
    await Actor.refreshValues(caller);
    return caller.winners;
  });
  {
    await using runtime = await start(file);
    await runtime.run(async () => (await Actor.ofNamed(Caller, "race").orSpawn(() => ({}))).raceThenWait.runDetached(`${url}slow`, until));
    // The timer wins and the request finishes; the runtime stops while the delivery waits.
    await settle(700);
    expect(await winners(runtime)).toEqual([]);
  }

  await settle(until - Date.now() + 50);
  await using runtime = await start(file);
  await settle(300);
  expect(received).toHaveLength(1);
  // Replayed at once, the request would beat the 100 ms timer; the rerun keeps the first run's order.
  expect(await winners(runtime)).toEqual(["timer"]);
});

test("the replay check fails a run whose rerun would differ, and passes the runs that replay alike", async () => {
  const runtime = await start(freshFile());
  await runtime.run(async () => {
    const caller = await Actor.ofNamed(Caller, "keys").orSpawn(() => ({}));
    caller.postThenWait.runDetached(url, 0);
    caller.makeKey.runDetached();
  });
  await settle(500);
  // The rerun of the post replayed its request instead of sending it again.
  expect(received).toHaveLength(1);
  await expect(runtime[Symbol.asyncDispose]()).rejects.toThrow(
    "The rerun of days/test/Caller.makeKey on actor_1 differs from its first run: it sent a commit of key (return) with other values than the first run's",
  );
});
