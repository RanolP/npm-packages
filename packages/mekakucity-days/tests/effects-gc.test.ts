// What a run holds weakly must not change with when garbage collection runs, or a rerun could differ from the run
// it replays. The actor isolates' wrappers are tested here, in Node, where collection can be forced.
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import { EffectJournal, installEffects } from "../src/isolate/effects.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
installEffects();

/** Collects after the current job, which keeps every WeakRef target it touched, and lets finalizers run. */
const collect = async (): Promise<void> => {
  for (let round = 0; round < 3; round++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const journal = () => new EffectJournal(
  { run: "r", path: "", recorded: [], retry: { retries: 0, network: false, statuses: [] } },
  { record: () => {}, body: () => Promise.reject(new Error("no bodies")), mismatch: () => {} },
);

test("a WeakRef made during a run keeps its target through a collection until the run ends", async () => {
  const run = journal();
  const ref = run.run(() => new WeakRef({}));
  try {
    await collect();
    expect(ref.deref()).toBeDefined();
  } finally {
    run.close();
  }
  await collect();
  expect(ref.deref()).toBeUndefined();
});

test("a WeakRef made outside any run lets its target go", async () => {
  const ref = new WeakRef({});
  await collect();
  expect(ref.deref()).toBeUndefined();
});

test("a finalizer of a target collected during a run waits until no run is open", async () => {
  const finalized: string[] = [];
  const registry = new FinalizationRegistry((held: string) => finalized.push(held));
  const first = journal();
  const second = journal();
  registry.register({}, "target");
  try {
    await collect();
    expect(finalized).toEqual([]);
    first.close();
    expect(finalized).toEqual([]);
  } finally {
    first.close();
    second.close();
  }
  expect(finalized).toEqual(["target"]);
});

test("a finalizer runs at once when no run is open", async () => {
  const finalized: string[] = [];
  const registry = new FinalizationRegistry((held: string) => finalized.push(held));
  registry.register({}, "target");
  await collect();
  expect(finalized).toEqual(["target"]);
});
