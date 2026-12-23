import { Actor } from "@mekakucity/actors";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, expect, test } from "vitest";
import { DaysRuntime } from "../src/index.js";
import { SqliteStore } from "../src/sqlite.js";
import { Caller } from "./fixtures/effects.js";

const entries = [fileURLToPath(new URL("./fixtures/effects.ts", import.meta.url))];
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const start = (file: string) => DaysRuntime.start({ entries, store: SqliteStore.open(file) });
const freshFile = () => join(mkdtempSync(join(tmpdir(), "days-effects-")), "state.db");

/** Requests the server got, each answered with its own number. */
const received: { headers: IncomingHttpHeaders; body: string }[] = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk: Buffer) => (body += chunk.toString()));
  request.on("end", () => {
    received.push({ headers: request.headers, body });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ request: received.length }));
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  received.length = 0;
});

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
});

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
