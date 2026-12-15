import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { useDays } from "../src/vitest.js";
import { caller, provider, Who } from "./fixtures/context.js";

const module = fileURLToPath(new URL("./fixtures/context.ts", import.meta.url));
const days = useDays({ entry: module, context: { provider, module, export: "provider" } });

test("an action sees the caller of its root call", () => days().run(async () => {
  const who = await days().spawn(Who, {});
  expect(await caller.run("alice", () => who.whoami())).toBe("alice");
  expect(await caller.run("bob", () => who.whoami())).toBe("bob");
  expect(await who.whoami()).toBeUndefined();
}));

test("the caller follows the call to another actor", () => days().run(async () => {
  const [first, second] = [await days().spawn(Who, {}), await days().spawn(Who, {})];
  expect(await caller.run("alice", () => first.ask(second))).toBe("alice");
}));

test("a detached action has no caller and originates at its own actor", async () => {
  const [sender, target] = await days().run(async () => [await days().spawn(Who, {}), await days().spawn(Who, {})]);
  await days().run(() => caller.run("alice", () => sender.sendNote(target)));
  await expect.poll(() => days().run(() => target.notes())).toEqual([`-@${target.id}`]);
});

test("hooks of a failed local action roll back with it; the others run after the final commit", () => days().run(async () => {
  const who = await days().spawn(Who, {});
  await who.bump();
  expect(await who.read()).toBe(1);
  expect(await who.log()).toEqual(["failed inner rolled back", "caught", "outer committed v1 value", "inner committed"]);
}));

test("a failed action runs its onRollback hooks and none of its afterCommit hooks", () => days().run(async () => {
  const who = await days().spawn(Who, {});
  await expect(who.bumpThenFail()).rejects.toThrow("outer failure");
  expect(await who.read()).toBe(0);
  expect(await who.log()).toEqual(["rolled back"]);
}));
