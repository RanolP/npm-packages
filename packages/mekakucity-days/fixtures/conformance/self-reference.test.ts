import { ActorRuntime, ActorScheduleError } from "@mekakucity/actors";
import { expect, test } from "vitest";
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

test("runs an absolute schedule in the past promptly", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s3");
  await ref.sendPast();
  await settle(300);
  expect((await ref.read()).count).toBe(1);
});

// Contract difference: a scheduled self-message runs in send order, not by due time (observed ["late","early"]).
test.fails("orders detached messages by due time before send order", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s4");
  await ref.sendOrdered();
  await settle(600);
  expect((await ref.read()).order).toEqual(["early", "late"]);
});

test("rejects invalid schedule options when schedule is called", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s5");
  const schedule = ref.increment.schedule as (options: unknown) => unknown;
  expect(() => schedule({ after: { ms: -1 } })).toThrow(ActorScheduleError);
  expect(() => schedule({ after: { ms: Number.NaN } })).toThrow(ActorScheduleError);
  expect(() => schedule({ at: new Date(Number.NaN) })).toThrow(ActorScheduleError);
  expect(() => schedule({})).toThrow(ActorScheduleError);
  expect(() => schedule({ after: { ms: 1 }, at: new Date() })).toThrow(ActorScheduleError);
});

// Contract difference: asRef during construction throws ActorRuntimeError instead of ActorSelfRefUnavailableError.
test.fails("keeps asRef off actor references and rejects it during construction", async () => {
  const ref = await rt().spawn(SelfSender, {}, "s6");
  expect("asRef" in ref).toBe(false);
  expect((await ref.read()).errorName).toBe("ActorSelfRefUnavailableError");
});
