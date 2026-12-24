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

## Run test files in a days isolate

`daysPool` is a vitest pool that runs each test file in an app isolate of `days --apps`, so the code under test sees what it sees in production: the isolate's web APIs and Node built-ins, and no others.

```ts
// vitest.config.ts
import { defineConfig } from "vitest/config";
import { daysPool } from "@mekakucity/days/vitest-pool";

export default defineConfig({ test: { pool: daysPool() } });
```

- vitest's APIs work as in Node: `vi.mock` with or without a factory, `__mocks__` files, `vi.fn`, `vi.stubGlobal`, fake timers, snapshot files, inline snapshots and console capture.
- Each test file gets its own host process and isolate, with the working directory and `process.env` vitest gives its workers, and no memory or time limits.
- Packages that vitest runs outside its module graph, such as most of node_modules, run in the isolate one file at a time, as Node runs them. Their `node:*` imports get the isolate's built-ins; a `require` of any other built-in throws when it runs.
- The isolate has no file system. A test reads its fixtures with a `?raw` import or `node:fs/promises`, whose calls go through the pool; synchronous `node:fs` calls such as `readFileSync` throw. vitest's snapshots read and write files through the pool too, and its search for `__mocks__` files sees the project's files as they were when the test file started.
- `node:sqlite` opens in-memory databases (`:memory:`), with Node's statements, parameters, results and `serialize`/`deserialize`. It reads integers as numbers only, and refuses file paths.
- The pool bundles its worker from the project's own vitest, which must be 4.1.
- `useDays` runs the actors in the test file's own isolate, with the `entry` modules loaded as the test file's imports are. `vi.mock`, `vi.stubGlobal` and fake timers reach the actors, and fake timers also drive their detached messages and timers. Each actor keeps its own runtime and every value between actors goes through the codec, as between isolates, but module-level variables are shared, and `binary` and `context.module` are not used.

## Use the runtime directly

```ts
import { DaysRuntime } from "@mekakucity/days";

await using runtime = await DaysRuntime.start({ entries: ["./src/counter.ts"] });
await runtime.run(async () => { /* spawn and call actors */ });
```

`runtime.fork()` switches to a copy of the committed state and `runtime.drop()` returns to the state before it.

`env` gives the actors a `process.env` and a `cloudflare:workers` `env`, as a deploy's `env` gives an app's actors, such as a dev server handing its own settings to them. It reaches the host through its environment, not its command line, which other users of the machine can list:

```ts
await using runtime = await DaysRuntime.start({ entries: ["./src/actors.ts"], env: { API_URL: "http://localhost:3000" } });
```

## Choose where state lives

`DaysRuntime.start` takes a `store`. `MemoryStore`, the default, keeps everything in the process. `SqliteStore` keeps committed actors, named bindings and queued detached messages in a SQLite file:

```ts
import { DaysRuntime } from "@mekakucity/days";
import { SqliteStore } from "@mekakucity/days/sqlite";

await using runtime = await DaysRuntime.start({ entries: ["./src/actors.ts"], store: SqliteStore.open("./days.db") });
```

- A runtime started on the same file continues where the previous one stopped: actors come back at their last commit, and messages it left queued are delivered.
- An action's detached messages are written with its last commit, and go out once the root that called it ends. A stop before then delivers them after the restart.
- A delivered message leaves the file with its action's last commit. Only a message whose action had not finished when the process stopped, or when the runtime closed during it, runs again. A timer's run does the same.
- A run that goes again does not repeat what the stopped one finished. The actors its unfinished actions committed to go back to the state those actions started from, and each call or spawn that finished answers with what it answered before instead of running again. Its outside effects replay too, as the next section says. A run that makes different calls than the stopped one runs them from the first call that differs.
- One store at a time may open a file; a second `SqliteStore.open` throws. The lock lives in `<file>.lock`, so tools such as Litestream can still read the database, and it is released when the process dies. The runtime closes its store when disposed.
- `SqliteStore` cannot fork, so `useDays` keeps using memory.
- Timers inside actor isolates and `afterCommit` hooks do not survive a restart.

## Runs that go again replay their outside effects

A detached delivery, a timer's run, and the calls they make journal what their actions did outside: every `fetch`, with its whole response; the clock and random values they read (`Date`, `performance.now`, `Math.random`, `crypto.getRandomValues`, `crypto.randomUUID`); and when their `setTimeout` timers fired. A run that goes again after a restart replays these in the order they completed, so it reads the same values, gets the same responses without sending the requests again, and sees its timers fire in the same turn without waiting. From the first thing it asks for that the stopped run did not, it runs for real.

- Each request of such a run carries an `idempotency-key` header unless the app set one: a hash of the store, the run and the request's place in it. A store takes a random identity when it is made, and each firing of a timer a random run, so no two runs share a key. A timer's retry keeps its first attempt's run, so its requests carry the same keys, and a server that keeps them acts once.
- A request that got no response is retried in place, up to 3 times from 250 ms, with the same key, when sending it again is safe: its method is `GET`, `HEAD`, `OPTIONS`, `TRACE`, `PUT` or `DELETE`, or the app set its own `idempotency-key`, which says its server acts on the request once. Any other request, such as a `POST`, fails to the action, as the server may have acted on it. `fetchRetry: { statuses: [429, 503] }` on `DaysRuntime.start`, or a deploy's `actors.fetchRetry`, retries those statuses too, for any method, after the wait `retry-after` asks for, up to 30 s; `retries: 0` turns retries off.
- An action that throws an error named `NonRetryableError` from a timer's run clears the timer instead of having it retried.
- Each action of such a run starts in a fresh actor isolate. Every isolate evaluates the actor modules with the same clock and `Math.random` values, fixed when the bundle is built. `crypto` values stay live, so a key made while the modules load stays secret, and differs from one isolate to the next. A `WeakRef` made during a run holds its target until the run ends, and `FinalizationRegistry` callbacks wait until no run is open.
- A response body over 64 KiB is kept in its own journal row, read when a rerun reaches it. A journaled `fetch` reads its whole response before the action sees it, so its body does not stream, and a response that never ends, such as server-sent events, never reaches the action: fetch it from a direct call, which is not journaled.
- The journal keeps responses as they came, unencrypted, in the store until the run ends. A response that carries a secret is as safe as the store's database file.
- `setInterval`, `crypto.subtle` keys and anything else a run reads outside these are not journaled. `replayCheck: true` on `DaysRuntime.start`, which `useDays` turns on outside the days vitest pool, runs each top-level action of these runs again in a fresh isolate on what it recorded, with nothing going out, and throws from `drop()` and disposal how a rerun differed, so a test fails on what a restart would replay differently.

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

What an app isolate of `days --apps` has (see below): deno's web APIs, `fetch`, `console` (written to stderr) and the Node built-ins listed there, by `node:` name or without it. As with Workers' `nodejs_compat`, another Node built-in, such as `node:fs`, imports with its export names, and using any of them throws. In tests, `fetch` sends the request as it is; the actors of an app carry the app's `outbound` headers, and see its `env` in `process.env`. `this.ctx` throws `ActorContextUnavailableError` unless `useDays` gets a `context`.

With the default `MemoryStore`, state lives in the process's memory. Nothing survives the process, and detached messages run on its timers.

## Serve Worker-style apps (experimental)

`days --apps <config.json>` serves many Worker-style bundles from one process. Each app runs in its own isolate on its own thread. The config file sets everything else:

```json
{
  "listen": "0.0.0.0:8080",
  "admin": "/run/days/admin.sock",
  "deployments": "/var/lib/days/deployments.json",
  "drainTimeoutMs": 30000,
  "telemetry": "http://collector:8686/days"
}
```

Apps are served on the TCP address `listen`, such as `0.0.0.0:8080` behind a reverse proxy, and managed on the Unix socket `admin`, which only its owner can open. Both speak HTTP/1.1 and HTTP/2 without TLS (h2c). `listen` and `admin` are required, the rest optional; an unknown key fails at start.

The admin socket, readable only by its owner, manages apps:

| Request | Answer |
| --- | --- |
| `PUT /apps/<name>` with `{"dir":"/path","env":{"KEY":"value"}}` | `{"deployed":true}` once the app loaded, or an error status with `{"error":"..."}` |
| `DELETE /apps/<name>` | `{"existed":true}` |
| `GET /apps` | `{"apps":["<name>"]}` |

- A deploy loads `<dir>/index.js` and serves `<dir>/assets` as `ASSETS`. Requests sent before an app's first deploy loads wait for it.
- A redeploy keeps the running version serving until the new one loads. When the new one fails to load, the old one stays.
- A remove lets requests in flight finish.
- `"outbound": [{"origin": "https://api.example.com", "headers": {"x-app-id": "my-app", "authorization": "Bearer ..."}}]` gives the app an identity on its outbound requests. days adds those headers to the app's `fetch` calls to exactly that origin (scheme, host and port), over any the app set; other origins never get them, and the app cannot read them. Redirects are followed by days, so a hop to another origin drops them, along with the app's own `authorization` and `cookie`. `PUT /apps/<name>/outbound` with the array replaces them in the running version without reloading it, and in the deployments file.
- `"actors": {"pool": 4, "idleMs": 300000, "maxIsolates": 128}` sets how the app's actor isolates are kept, with these defaults. `pool` isolates wait loaded with `actors.js` for an actor. An actor gives its isolate up after `idleMs` with no action running and no timer pending in it, or when `maxIsolates` actors already have one and it was used longest ago; its next call loads it in a fresh isolate from its last commit. `null` turns `idleMs` or `maxIsolates` off. In-isolate timers and module-level variables go with the isolate. `"fetchRetry": {"retries": 3, "network": true, "statuses": [429, 503]}` in it sets how the fetch calls of the actors' delivery and timer runs retry, as `DaysRuntime.start`'s `fetchRetry` does; `statuses` holds error statuses only and is empty by default.
- `"limits": {"heapMb": 128, "blockMs": 30000, "actionMs": 3600000}` holds every isolate of the app, its actors' included, to at most `heapMb` MiB of memory and to running JavaScript for at most `blockMs` ms without awaiting. An actor action may take at most `actionMs` ms, awaiting included. `heapMb` and `blockMs` left out are the Workers ones, and `actionMs` an hour, as shown; `null` turns a limit off.
  - An app isolate that goes over is dropped and its requests in flight fail: before their head with 500, after it with a body cut short. A fresh version of the same deploy replaces it, and later requests wait for that one.
  - A version that stops again within a minute of the last stop starts after a delay: 1 s, doubling with each further stop up to 60 s. Requests meanwhile get 503 with `Retry-After`.
  - An actor isolate that goes over is dropped and its running action fails with `ActorRuntimeError`. The actor starts again in a fresh isolate from its last commit.
  - An actor action that awaits a promise nothing left in its isolate can settle, such as `new Promise(() => {})`, fails at once the same way. One that awaits a timer, a fetch or another actor that never answers fails at `actionMs`.
  - `blockMs` bounds the CPU time of one run of JavaScript, not a request's total CPU time as on Workers: a handler that awaits between steps can run longer, and time a run waits, such as for the disk in a synchronous call, does not count. `heapMb` counts the V8 heap together with the memory of ArrayBuffers and WebAssembly memories, which lives outside it. A buffer nothing holds counts until the garbage collector frees it, so an isolate that keeps replacing a buffer of close to half of `heapMb` can go over it.

On SIGTERM or Ctrl-C, days stops accepting connections and answers 503 to new requests on connections already open. It lets the requests in flight finish and the apps' actors finish their running actions, sends the rest of their responses to clients still reading them, then exits. A response that never ends holds the exit until the supervisor kills days, as `docker stop` does after its timeout; `drainTimeoutMs` makes days exit after that long instead, cutting off what is still running. Committed actor state stays, and an action that did not finish runs again after the next start.

Set `telemetry` to a URL to send spans and logs. days POSTs them to `url` as batches of JSON lines (`application/x-ndjson`), at least once a second, for a collector such as Vector to store. Each line has `signal` (`traces` or `logs`), `app` and `node` (the host name), then the columns of celld's telemetry: a span has `trace_id`, `span_id`, `parent_span_id`, `parent_remote`, `name`, `kind`, `start_unix_us`, `duration_us`, `ok`, `error`, `cell`, `queue_wait_us`, `url` and `http_status`; a log has `trace_id`, `span_id`, `time_unix_us` and `body`.

- Every request gets a server span, under the caller's span when it sends `traceparent`. Each actor action it calls gets a server span with the actor in `cell` and its mailbox wait in `queue_wait_us`, and each `fetch` a client span, sent with `traceparent` unless the app set one.
- A console line is a log of the span it ran in; `console.warn` and `console.error` lines start with `WARN ` and `ERROR `, and a line is cut at 8 KiB.
- A batch the collector refuses is dropped, and so are new records once 16384 wait. On SIGTERM, days sends what is queued before it exits.

Set `deployments` to a file to keep the deployed apps across a restart. days writes every deploy that loaded, and drops every remove, into that file, which holds the apps' `env` and is readable only by its owner. A days started on the same file deploys those apps again; requests sent before they load wait for them. An app that fails to load then stays in the file for the next start.

The app port sends `/apps/<name>/...` to app `<name>` with the URL unchanged, so a bundle built for the base path `/apps/<name>` routes as it would anywhere else.

- Request and response bodies stream both ways. HTTP/1.1 holds each connection, and HTTP/2 each stream, to the pace its client reads, so a slow client slows only its own request, and an upstream body the app streams from stops being read with it.
- A client that goes away aborts the request's `signal` and cancels its response body, so an upstream `fetch` given that signal, or whose body the app returns, drops its connection.
- A handler that throws before it responds answers 500; one that fails mid-body cuts the body short.

### Run an app's actors

A deploy with `"state": "/path/app.db"` also runs the actors that `<dir>/actors.js` defines, each in its own isolate, and keeps them in that SQLite file. Build `actors.js` with `bundleActors`, and call the actors from the app through `appActorRuntime`:

```ts
// build script
import { bundleActors } from "@mekakucity/days";
await bundleActors(["./src/actors.ts"], "./dist/actors.js");
```

```ts
// the app's fetch handler, bundled into index.js
import { Actor } from "@mekakucity/actors";
import { appActorRuntime } from "@mekakucity/days/app";
import { Counter } from "./actors.js";

export default {
  async fetch(request: Request): Promise<Response> {
    const runtime = await appActorRuntime();
    return runtime.run(async () => {
      const counter = await Actor.ofNamed(Counter, "visits").orSpawn(() => ({ initial: 0 }));
      return new Response(String(await counter.add(1)));
    });
  },
};
```

- The app's actor rules run in its own isolate, so an app reaches only its own actors and its own state file.
- State, named actors, queued detached messages and timers survive a redeploy and a restart of days, as with `SqliteStore`. Once an app loads, it delivers what is due without waiting for a request.
- One version of an app at a time holds the state file. A redeploy's new version opens it once the old one finished its running actions; requests that call actors wait until then. The lock is the one `SqliteStore` takes, so a Node process and days never write one file at once.
- `appActorRuntime({ context })` gives actors `this.ctx`: bundle the same provider into `actors.js` with `bundleActors`'s `context`.
- Actor isolates of an app evaluate `actors.js` instead of starting from a snapshot of it.

An app isolate has deno's web APIs, a `fetch` the host sends over HTTP/1.1, HTTP/2 or HTTPS, whose response body streams in as it arrives, the `node:assert`, `node:async_hooks`, `node:buffer`, `node:crypto`, `node:events`, `node:os`, `node:path`, `node:process`, `node:querystring`, `node:stream`, `node:string_decoder`, `node:timers`, `node:url` and `node:util` modules, under their `node:` names or without them, and `cloudflare:workers`. `events`, `stream`, `string_decoder` and `path` are Node's own, from their npm ports; the others cover what packages commonly use, and `os` answers as a machine with nothing to report. An app deployed without a heap limit (`"heapMb": null`), such as the vitest pool's, also gets `node:sqlite` for in-memory databases; with a limit, opening one throws, since the limit does not count SQLite's memory. Its `env` holds the deploy's `env` values and `ASSETS`. days has no Durable Objects or Workflows: an app keeps state in actors, so a bundle that imports `DurableObject` or `WorkflowEntrypoint` fails to deploy.
