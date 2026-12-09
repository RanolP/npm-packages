import { ActorRuntime } from "@mekakucity/actors";
import { expect, test } from "vitest";
import { Ledger } from "./ledger.js";

test("spawns a Ledger, adds and reads", async () => {
  const runtime = ActorRuntime.current("ledger test");
  const ledger = await runtime.spawn(Ledger, {}, "root-ledger");
  await ledger.add(2);
  await ledger.add(3);
  expect(await ledger.read()).toBe(5);
});
