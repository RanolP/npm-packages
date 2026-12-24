import { ActorRuntime, ActorScheduleError } from "@mekakucity/actors";
import { expect, vi } from "vitest";
import { test } from "./days.js";
import { SelfSender } from "./actors.js";

const rt = () => ActorRuntime.current("conformance");
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("runs a detached self-message after the sending action commits", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s1");
  await ref.send();
  await settle(300);
  expect((await ref.read()).count).toBe(2);
});

test("discards a detached self-message when the sending action rolls back", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s2");
  await expect(ref.sendThenFail()).rejects.toThrow("rollback");
  await settle(300);
  expect((await ref.read()).count).toBe(0);
});

test("runs a timer due in the past promptly, then clears its field", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s3");
  await ref.ringPast();
  await settle(300);
  const { count, ring } = await ref.read();
  expect(count).toBe(1);
  expect(ring).toBeNull();
});

test("runs a timer at its time, after messages sent with it", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s4");
  // Due long after "early" runs, however slow the machine.
  const due = Date.now() + 1_000;
  await ref.ringLate(1_000);
  await vi.waitFor(async () => expect((await ref.read()).order).toEqual(["early"]), { timeout: 800, interval: 25 });
  expect(Date.now()).toBeLessThan(due);
  await vi.waitFor(async () => expect((await ref.read()).order).toEqual(["early", "late"]), { timeout: 5_000, interval: 25 });
});

test("retries a timer whose action failed and shows the attempt", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s7");
  await ref.ringFlaky();
  await settle(2_500);
  const { order, ring } = await ref.read();
  expect(order).toEqual(["attempt 1"]);
  expect(ring).toBeNull();
});

test("clears a timer whose action failed with a NonRetryableError instead of retrying it", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s9");
  await ref.ringFatal();
  await settle(300);
  const { count, ring } = await ref.read();
  expect(count).toBe(0);
  expect(ring).toBeNull();
});

test("rejects an action that made a timer without storing it", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s8");
  await expect(ref.forget()).rejects.toThrow("did not store it");
});

test("rejects invalid schedule options when the timer is made", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s5");
  for (const options of [{ after: { ms: -1 } }, { after: { ms: Number.NaN } }, {}, { after: { ms: 1 }, at: new Date() }]) {
    expect(await ref.makeTimer(options)).toBe(ActorScheduleError.name);
  }
});

test("keeps asRef off actor references and rejects it during construction", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s6");
  expect("asRef" in ref).toBe(false);
  expect((await ref.read()).errorName).toBe("ActorSelfRefUnavailableError");
});
