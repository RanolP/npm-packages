# @mekakucity/days

`@mekakucity/days` runs `@mekakucity/actors` for tests. Every actor runs in its own V8 isolate of a days host process, so an actor only sees what the actor contract lets it see: its own state, its input, and other actors through refs.

## Install

```sh
pnpm add -D @mekakucity/actors @mekakucity/days vitest
```

The host binary comes from an optional platform package: `@mekakucity/days-darwin-arm64`, `-linux-x64` or `-linux-arm64` (glibc).

## Test actors with vitest

Call `useDays` once per test file with the modules that define your actors.

```ts
import { Actor } from "@mekakucity/actors";
import { beforeAll, expect, test } from "vitest";
import { useDays } from "@mekakucity/days/vitest";
import { Counter } from "../src/counter.js";

const days = useDays({ entry: "./src/counter.ts" });

beforeAll(() => days().spawn(Counter, { initial: 10 }, "shared"));

test("adds", () => days().run(async () => {
  const counter = await Actor.ofNamed(Counter, "shared").orThrow();
  expect(await counter.add(2)).toBe(12);
}));

test("starts from the beforeAll state again", () => days().run(async () => {
  const counter = await Actor.ofNamed(Counter, "shared").orThrow();
  expect(await counter.add(0)).toBe(10);
}));
```

- `useDays` bundles the `entry` modules into the actor isolates and starts one host for the file.
- Writes from `beforeAll` form the file's base state. Every test runs on a copy of it that is dropped when the test ends, passed or failed. Tests in one file must not run concurrently.
- Module-level variables are not actor state. When a test ends, days drops the isolates of the actors that ran during it, and their next isolate starts with the modules as freshly evaluated. Actors the test did not run keep their isolates. Keep state that tests rely on in `@state` fields.
- The host keeps a few isolates loaded with the bundle ahead of use, so only the first actor of a file waits for one to load. Isolates start from a V8 snapshot of the evaluated modules, so values made while a module evaluates, such as a random id, are the same in every isolate; make them on first use instead. Modules that leave a timer running when they load cannot be snapshotted, and every isolate evaluates them instead, which is slower.
- `days().run(work)` makes the runtime current for `work` as one root: detached messages it sends go out after `work` returns, and are dropped if it throws.

Test files run in Node, so vite must lower decorator syntax for them. Vite 6 and 7 do; on Vite 8, add a transform that lowers decorators (for example an esbuild plugin) to the vitest config.

## Use the runtime directly

```ts
import { DaysRuntime } from "@mekakucity/days";

await using runtime = await DaysRuntime.start({ entries: ["./src/counter.ts"] });
await runtime.run(async () => { /* spawn and call actors */ });
```

`runtime.fork()` switches to a copy of the committed state and `runtime.drop()` returns to the state before it.

## Choose where state lives

`DaysRuntime.start` takes a `store`. `MemoryStore`, the default, keeps everything in the process. `SqliteStore` keeps committed actors, named bindings and queued detached messages in a SQLite file:

```ts
import { DaysRuntime } from "@mekakucity/days";
import { SqliteStore } from "@mekakucity/days/sqlite";

await using runtime = await DaysRuntime.start({ entries: ["./src/actors.ts"], store: SqliteStore.open("./days.db") });
```

- A runtime started on the same file continues where the previous one stopped: actors come back at their last commit, and messages it left queued are delivered.
- An action's detached messages are written with its last commit, and go out once the root that called it ends. A stop before then delivers them after the restart.
- A delivered message leaves the file with its action's last commit. Only a message whose action had not finished when the process stopped runs again.
- One store at a time may open a file; a second `SqliteStore.open` throws. The lock lives in `<file>.lock`, so tools such as Litestream can still read the database, and it is released when the process dies. The runtime closes its store when disposed.
- `SqliteStore` cannot fork, so `useDays` keeps using memory.
- Timers inside actor isolates and `afterCommit` hooks do not survive a restart.

## Give actors `this.ctx`

Pass the app's `ActorContextProvider` and the module that exports it:

```ts
import { actorContextProvider } from "../src/actor-context.js";

const days = useDays({
  entry: "./src/actors.ts",
  context: { provider: actorContextProvider, module: "./src/actor-context.ts", export: "actorContextProvider" },
});
```

- `provider.carry()` runs in the test process when a test calls an actor, so it sees the test's async context, such as the current caller.
- `module` is bundled into the actor isolates, and its `export` builds `this.ctx` there from the carried value. It must be the same provider as `provider`.
- A call from one actor to another carries the same value. A detached action gets no carried value, and its `origin` is its own actor.
- `afterCommit` hooks run after the commit they belong to, and `onRollback` hooks after the state is restored. The hooks of a failed same-actor call roll back with it.

## What an actor isolate has

`structuredClone`, `setTimeout`/`setInterval`, `console` (written to stderr), `crypto.getRandomValues` and `crypto.randomUUID`, and `TextEncoder`/`TextDecoder`. Importing any other `node:*` module fails when the actors are bundled. `this.ctx` throws `ActorContextUnavailableError` unless `useDays` gets a `context`.

With the default `MemoryStore`, state lives in the process's memory. Nothing survives the process, and detached messages run on its timers.

## Serve Worker-style apps (experimental)

`days --apps` serves many Worker-style bundles from one process. Each app runs in its own isolate on its own thread. The controller writes one JSON message per line on stdin, and days answers each on stdout. Answers come back in the order they finish, so match them by `id`:

| Message | Answer |
| --- | --- |
| `{"t":"deploy","id":1,"app":"a","dir":"/path","env":{"KEY":"value"}}` | `{"id":1,"t":"deployed"}` |
| `{"t":"request","id":2,"app":"a","method":"GET","url":"http://host/path","headers":[["name","value"]],"body":null}` | `{"id":2,"t":"response","status":200,"headers":[["name","value"]]}`, then `{"id":2,"t":"chunk","body":"..."}` for each part of the body as the app produces it, then `{"id":2,"t":"end"}` |
| `{"t":"abort","app":"a","id":2}` | none of its own: request 2 ends with an `error` |
| `{"t":"remove","id":3,"app":"a"}` | `{"id":3,"t":"removed","existed":true}` |

Bodies are base64. A message that fails answers `{"id":N,"t":"error","message":"..."}`. A request whose handler throws, or that the controller aborts, ends with that line instead of whatever it has not sent yet.

- A deploy loads `<dir>/index.js` and serves `<dir>/assets` as `ASSETS`. Requests sent before an app's first deploy loads wait for it.
- A redeploy keeps the running version serving until the new one loads. When the new one fails to load, the old one stays.
- A remove lets requests in flight finish.
- Body chunks wait while the controller is behind: once about 1 MiB of them is unread, an app produces its next chunk only after the controller reads more, and an upstream it streams from stops being read. Other lines never wait.
- An abort aborts the request's `signal` and cancels its response body, so an upstream `fetch` given that signal, or whose body the app returns, drops its connection.

An app isolate has deno's web APIs, a `fetch` the host sends over HTTP/1.1, HTTP/2 or HTTPS, whose response body streams in as it arrives, the `node:async_hooks`, `node:buffer`, `node:crypto`, `node:events`, `node:process` and `node:util` subsets apps use, and `cloudflare:workers`. Its `env` holds the deploy's `env` values and `ASSETS`. `DurableObject` and `WorkflowEntrypoint` are empty base classes.
