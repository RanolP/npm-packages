import { ActorRuntimeError } from "@mekakucity/actors";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import { daysBinary } from "../src/binary.js";
import { bundleActors } from "../src/bundle.js";
import { DaysHost } from "../src/host.js";
import type { HostRequest } from "../src/protocol.js";

const type = "days/test/Counter";
const requests: [string, HostRequest][] = [];
let version = 0;
let host: DaysHost;

beforeAll(async () => {
  const bundle = join(mkdtempSync(join(tmpdir(), "days-host-")), "actors.js");
  await bundleActors([fileURLToPath(new URL("./fixtures/counter.ts", import.meta.url))], bundle);
  host = new DaysHost(daysBinary(), bundle, (actor, request) => {
    requests.push([actor, request]);
    if (request.op === "commit") return ++version;
    if (request.op === "call") return { value: 40, version: 0, snapshot: { count: 40 } };
    throw new Error(`unexpected ${request.op}`);
  });
});

afterAll(() => host.close());

test("constructs an actor, runs an action and commits the changed state", async () => {
  requests.length = 0;
  expect(await host.invoke("a", { type, init: { input: { start: 1 }, snapshot: null, version: 0 } })).toEqual({ count: 1 });
  expect(await host.invoke("a", { type, action: "add", args: [2] })).toBe(3);
  expect(requests).toEqual([["a", { op: "commit", changed: { count: 3 }, end: "return" }]]);
});

test("commits before a call out and restores the entry state when an action fails", async () => {
  await host.invoke("b", { type, init: { input: { start: 0 }, snapshot: { count: 5 }, version: 0 } });
  requests.length = 0;
  const peer = { type, id: "c" };
  expect(await host.invoke("b", { type, action: "addAcross", args: [1, peer] })).toBe(40);
  expect(requests.map(([, request]) => request.op)).toEqual(["commit", "call"]);

  requests.length = 0;
  const failure = host.invoke("b", { type, action: "addThenFail", args: [3] });
  await expect(failure).rejects.toBeInstanceOf(RangeError);
  await expect(failure).rejects.toThrow("refused 3");
  // Nothing was committed during the failed action, so nothing is rolled back either.
  expect(requests).toEqual([]);
  expect(await host.invoke("b", { type, action: "add", args: [0] })).toBe(6);
});

test("runs each actor in its own isolate until it is forgotten", async () => {
  await host.invoke("d", { type, init: { input: { start: 0 }, snapshot: null, version: 0 } });
  await host.invoke("e", { type, init: { input: { start: 0 }, snapshot: null, version: 0 } });
  expect(await host.invoke("d", { type, action: "evaluations", args: [] })).toBe(1);
  expect(await host.invoke("e", { type, action: "evaluations", args: [] })).toBe(1);
  expect(await host.invoke("e", { type, action: "add", args: [2] })).toBe(2);

  await host.forget(["d"]);
  const lost = host.invoke("d", { type, action: "add", args: [1] });
  await expect(lost).rejects.toBeInstanceOf(ActorRuntimeError);
  await expect(lost).rejects.toThrow("not loaded");
  expect(await host.invoke("e", { type, action: "add", args: [1] })).toBe(3);

  // A forgotten actor comes back in a fresh isolate: its module ran once more, in that isolate only.
  await host.invoke("d", { type, init: { input: { start: 0 }, snapshot: { count: 7 }, version: 1 } });
  expect(await host.invoke("d", { type, action: "add", args: [1] })).toBe(8);
  expect(await host.invoke("d", { type, action: "evaluations", args: [] })).toBe(1);
});
