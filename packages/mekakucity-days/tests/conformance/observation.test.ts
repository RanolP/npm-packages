import { Actor, ActorRuntime, type ActorReadInfo } from "@mekakucity/actors";
import { expect } from "vitest";
import { test } from "./days.js";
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
  expect(reads).toEqual([
    { actor, version: 0, key: "count" }, { actor, version: 0, changes: { since: 0, fields: [] } }, { actor, version: 0 },
  ]);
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
  expect(reads).toEqual([{ actor: { type: caller.type, id: caller.id }, version: 0, changes: { since: 0, fields: [] } }]);
});

test("reports with a call's reply the fields its commits changed since the call started", async () => {
  const reads: ActorReadInfo[] = [];
  const target = await rt().spawn(Observed, {}, "o9");
  const caller = await rt().spawn(Observed, { target }, "o8");
  await Actor.observeReads(async () => {
    await caller.increment();
    // A segment commit at the call to the target, then the last commit.
    await caller.commitEventsAcrossCall();
  }, (read) => reads.push(read));
  const actor = { type: caller.type, id: caller.id };
  expect(reads).toEqual([
    { actor, version: 1, changes: { since: 0, fields: ["count"] } },
    { actor, version: 2, changes: { since: 1, fields: ["flag"] } },
  ]);
});

test("emits a segment commit at a cross-actor call", async () => {
  const target = await rt().spawn(Observed, {}, "o7");
  const caller = await rt().spawn(Observed, { target }, "o6");
  const events = await caller.commitEventsAcrossCall();
  expect(events).toContainEqual({ actor: { type: caller.type, id: caller.id }, version: 1, changed: ["flag"] });
});
