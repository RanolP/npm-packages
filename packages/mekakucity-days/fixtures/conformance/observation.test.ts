import { Actor, ActorRuntime, type ActorReadInfo } from "@mekakucity/actors";
import { expect, test } from "vitest";
import { Observed } from "./actors.js";

const rt = () => ActorRuntime.current("conformance");

test("reports value, action, and refresh reads with their snapshot versions", async () => {
  const reads: ActorReadInfo[] = [];
  const ref = await rt().spawn(Observed, {}, "o1");
  await Actor.observeReads(async () => {
    expect(ref.count).toBe(0);
    await ref.noop();
    await Actor.refreshValues(ref);
  }, (read) => reads.push(read));
  const actor = { type: ref.type, id: ref.id };
  expect(reads).toEqual([{ actor, version: 0, key: "count" }, { actor, version: 0 }, { actor, version: 0 }]);
});

test("keeps the version after a read-only action and raises it after a write", async () => {
  const reads: ActorReadInfo[] = [];
  const ref = await rt().spawn(Observed, {}, "o2");
  await Actor.observeReads(async () => {
    await Actor.refreshValues(ref);
    await ref.noop();
    await Actor.refreshValues(ref);
    await ref.increment();
    await Actor.refreshValues(ref);
  }, (read) => reads.push(read));
  expect(reads.map((read) => read.version)).toEqual([0, 0, 0, 1, 1]);
});

test("reports the key of a single-field snapshot read", async () => {
  const reads: ActorReadInfo[] = [];
  const ref = await rt().spawn(Observed, {}, "o3");
  await Actor.observeReads(async () => {
    expect(ref.flag).toBe(false);
    await ref.noop();
  }, (read) => reads.push(read));
  expect(reads.map((read) => read.key)).toEqual(["flag", undefined]);
});

test("reports only the directly called actor across a cross-actor action", async () => {
  const reads: ActorReadInfo[] = [];
  const target = await rt().spawn(Observed, {}, "o5");
  const caller = await rt().spawn(Observed, { target }, "o4");
  await Actor.observeReads(() => caller.readsStateTarget(), (read) => reads.push(read));
  expect(reads).toEqual([{ actor: { type: caller.type, id: caller.id }, version: 0 }]);
});

// Contract difference: katsudou's runtime never emits commit events to onCommit listeners (observed an empty list).
test.fails("emits a segment commit at a cross-actor call", async () => {
  const target = await rt().spawn(Observed, {}, "o7");
  const caller = await rt().spawn(Observed, { target }, "o6");
  const events = await caller.commitEventsAcrossCall();
  expect(events).toContainEqual({ actor: { type: caller.type, id: caller.id }, version: 1, changed: ["flag"] });
});
