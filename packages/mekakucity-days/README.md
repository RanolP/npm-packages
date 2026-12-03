# @mekakucity/days

`@mekakucity/days` is the V8 actor host for `@mekakucity/actors`, with a vitest pool. The host (`katsudou`, a Rust binary built on deno_core) serves Stateful Actors, and the pool runs vitest test files inside it, so a test sees the same fresh heap per invocation, the same commit and rollback rules, and the same journaled clock and randomness as production.

Version 1.0.0 replaces the earlier in-process `InMemoryActorRuntime`; `InMemoryActorRuntime` and `@mekakucity/days/testing` are removed.

## Install

```sh
pnpm add -D @mekakucity/actors @mekakucity/days vitest
```

The host binary comes from an optional dependency, `@mekakucity/days-<platform>`, that your package manager selects for your machine. Supported platforms: darwin-arm64, linux-x64 and linux-arm64. On another platform the pool and the `katsudou` command fail with an error naming the platform and these three. The pool is tested with vitest 4.1.12; its `createPoolWorker` API is experimental, so pin the vitest version.

## Run the host

```sh
npx katsudou --app <APP_ID>=<BUNDLE_PATH>
```

`--app APP_ID=BUNDLE_PATH` registers an actor bundle (or `--worker APP_ID=DIR`); at least one is required. The command runs the binary with the same arguments and exit code.

## Test actors with vitest

Use `katsudouPool` as the vitest pool. `apps` maps an app id to the built actor bundle. Test and actor source that uses decorators must reach the host with the decorators lowered, because its V8 has no decorator syntax. Vite 6 and 7 do that with esbuild. Vite 8 transforms TypeScript with oxc, which leaves decorators in place, so add a plugin that lowers them with `esbuild` (installed as a dev dependency). In a pnpm workspace where `@mekakucity/actors` is a symlink, `server.deps.external` keeps it on the one copy the bundle uses.

```ts
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";
import { defineConfig } from "vitest/config";
import { katsudouPool } from "@mekakucity/days/vitest-pool";

export default defineConfig({
  plugins: [
    {
      name: "lower-decorators", // needed on Vite 8; harmless on Vite 6 and 7
      enforce: "pre",
      async transform(code, id) {
        if (!/\.tsx?$/.test(id) || id.includes("node_modules")) return;
        return transform(code, { loader: "ts", target: "es2022", sourcefile: id, sourcemap: "inline" });
      },
    },
  ],
  test: {
    include: ["*.test.ts"],
    server: { deps: { external: [/mekakucity-actors/] } },
    pool: katsudouPool({ apps: { demo: fileURLToPath(new URL("../actors/dist/actors.js", import.meta.url)) } }),
  },
});
```

A test file spawns actors on the current runtime:

```ts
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
```

Behavior to know:

- One host process runs per pool worker. Each test file starts from empty storage, and every test runs on a copy of it that is dropped when the test ends.
- Concurrent tests (`test.concurrent`, `sequence.concurrent`) fail with an error.
- A test that needs a fixed clock uses vitest's fake timers; journaling covers the actor invocations, not the test isolate.
- The pool cannot inject an `ActorContextProvider`, so `this.ctx` is unavailable in tests.
- Pass `binary` to `katsudouPool` to use a binary of your own.

Design notes are in `docs/test-runner.md`.
