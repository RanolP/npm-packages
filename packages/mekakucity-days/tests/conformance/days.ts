import { fileURLToPath } from "node:url";
import { test as vitestTest } from "vitest";
import { useDays } from "../../src/vitest.js";

const days = useDays({ entry: fileURLToPath(new URL("./actors.ts", import.meta.url)) });

type Body = () => unknown;

/** A vitest test whose body sees the days runtime as the current ActorRuntime. */
export const test = Object.assign(
  (name: string, body: Body) => vitestTest(name, () => days().enter(body)),
  { fails: (name: string, body: Body) => vitestTest.fails(name, () => days().enter(body)) },
);
