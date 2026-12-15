import { ActorRuntime } from "@mekakucity/actors";
import { expect } from "vitest";
import { test } from "./days.js";
import { Ring } from "./actors.js";

const rt = () => ActorRuntime.current("conformance");

test("reports a reentrant call chain as a reentrancy error", async () => {
  const a = await rt().spawn(Ring, {}, "a");
  const b = await rt().spawn(Ring, { peer: a }, "b");
  await a.setPeer(b);
  expect(await a.callPeerCaught()).toBe("reentrancy");
});

test("allows a call chain that does not revisit an actor", async () => {
  const leaf = await rt().spawn(Ring, {}, "leaf");
  const a = await rt().spawn(Ring, { peer: leaf }, "a");
  expect(await a.callLeaf()).toBe("leaf");
  expect(await a.callPeer()).toBe("done");
});
