# @mekakucity/days

## 1.13.1

### Patch Changes

- 6c0bbc2: On SIGTERM, days sends the rest of every response to its client before it exits. It exited once the apps had answered, so a client still reading a response, such as a large one, got it cut short.

## 1.13.0

### Minor Changes

- 0a2252c: A deploy's `limits.heapMb` counts the memory of an isolate's ArrayBuffers and WebAssembly memories together with its V8 heap, as Workers' memory limit does. Before, they lived outside the heap the limit counted, so an app could hold any amount of them. An isolate that goes over is replaced as before, and a buffer nothing holds counts until the garbage collector frees it.

## 1.12.0

### Minor Changes

- 551d7f8: A deploy's `limits.blockMs` counts the CPU time an isolate's JavaScript uses without awaiting, as Workers counts CPU time, instead of the time that passes. Time a run waits, such as for the disk in a synchronous call, no longer counts, so a slow disk does not stop an app that computes little.
- 2116244: A detached delivery or timer run journals its actions' outside effects: every `fetch`, with its whole response, and the clock and random values the actions read (`Date`, `performance.now`, `Math.random`, `crypto.getRandomValues`, `crypto.randomUUID`). A run that goes again after a restart replays them, so it sees what the first run saw and sends no request twice, until its code asks for something the first run did not; from there it runs for real. Each request of such a run carries an `idempotency-key` header, unless the app set one, which stays the same when a timer's run is retried, so a server that keeps idempotency keys acts on it once. The key includes a random identity each store takes when it is made, and each firing of a timer takes a random run, so runs of two stores, or two firings of a field, never share a key. A custom `DaysStore` now keeps an `identity` for its life, and a fork takes a new one.

  Such a fetch also retries in place, with the same key, before the action sees a failure that may pass: a request that got no response, by default, when sending it again is safe (an idempotent method, or an `idempotency-key` the app set), and the response statuses `DaysRuntime.start({ fetchRetry: { statuses } })` names, for any method, after the wait `retry-after` asks for. `fetchRetry.retries` caps the retries, 3 by default.

  So that a rerun sees what the first run saw, each action of such a run starts in a fresh actor isolate, every isolate evaluates the actor modules with the same clock and `Math.random` values, fixed when the bundle is built, while `crypto` values stay live, and a weak reference made during the run holds its target until the run ends, while finalizers wait until no run is open.

  An app of `days --apps` sets the same policy with its deploy's `actors.fetchRetry`.

  A rerun also fires the action's `setTimeout` timers that fired before, in the order they and the requests completed, without waiting for them again, so code that raced a request against a timer sees the same winner. A response body over 64 KiB is kept in its own journal row, read only when a rerun reaches it. The journal keeps responses unencrypted in the store until the run ends, and a journaled fetch reads its whole response, so its body does not stream. A rerun that asks for something the stopped run did not journals where it went its own way, so a run after it replays what it saw.

  `DaysRuntime.start({ replayCheck: true })`, which `useDays` turns on outside the days vitest pool, runs each top-level action of such a run again in a fresh isolate on what it recorded, without anything going out, and throws from `drop()` and disposal how a rerun differed, such as a key `crypto.subtle` made from randomness the journal does not capture. A test then fails on what a restart would have replayed differently.

- a2805da: A timer whose action throws an error named `NonRetryableError` is cleared from its field instead of retried, since running the same action again cannot succeed. `retryTimer` takes the error as its third argument and returns `null` for such an error; `isNonRetryableError` tells which errors those are. `@mekakucity/verify` checks it, and `@mekakucity/days`, `@mekakucity/durable-object` and `@mekakucity/verify` now need `@mekakucity/actors` 0.12.

### Patch Changes

- 3185fa0: An actor whose isolate went over its limits loads again in a fresh isolate. The host sent the failed action's answer before it stopped taking lines, so the runtime's next line, which loads the actor again, could reach the isolate being dropped and fail the call after it. The host now stops taking lines first, and the runtime runs again any invoke that did not run in a dropped isolate, the one that loads the actor included.
- f2c1726: A SQLite store makes its schema in one transaction, whole or not at all, so opening a new state file waits for the disk once instead of once per table. On a slow disk the many waits could run an app's actor start past its deploy's `blockMs`.

## 1.11.0

### Minor Changes

- 597cfc7: `DaysRuntime.start` takes `env`, the actors' `process.env` and `cloudflare:workers` `env`, as a deploy's `env` gives an app's actors. A dev server that runs an app's actors on a days host hands them its settings this way. The host reads it from `DAYS_ACTOR_ENV` in its environment, not from its command line, which other users of the machine can list.

## 1.10.1

### Patch Changes

- 617e191: Actor bundles get `node:util` and `node:async_hooks` from the isolate, as every other built-in, so a default import of either, or `util.inspect`, bundles. `bundleActors` used to swap in two smaller modules from before actor isolates had the app isolate's built-ins, and esbuild refused imports those lacked, such as the ones a Vite build emits.

## 1.10.0

### Minor Changes

- 8162aee: The read an action call reports carries `changes: { since, fields }`: the callee's version when the call started to run, and every `@state` field the call's commits changed on the way to the reply's version. A reader that holds the actor at `since`, such as a page that read one field before a mutation, can tell whether that field moved without seeing the commits, which on `@mekakucity/days` and `@mekakucity/durable-object` run in the called actor's own host. A call answered from an idempotency key or a journal without running reports no `changes`. `@mekakucity/verify` checks it, and the three packages now need `@mekakucity/actors` 0.11.

## 1.9.2

### Patch Changes

- 4d72c04: The vitest pool resolves packages outside vitest's module graph with the conditions that `--conditions` in the project's `execArgv` adds, as Node does. Before, a project that ran React Server Components with `execArgv: ["--conditions=react-server"]` loaded React's client build in the isolate and failed with "The \"react-server\" condition must be enabled".

  A test file in the pool can import `@mekakucity/days` itself, such as for `DaysRuntime`. Its import loaded esbuild, which a days isolate cannot run, for `bundleActors`; esbuild now loads when `bundleActors` runs.

## 1.9.1

### Patch Changes

- 42d1e55: An app of `days --apps` that imports a Node built-in without `node:`, such as `path` or `events`, deploys again. The module loader looked those names up as they were written, found no module and failed the deploy; it now loads them as their `node:` forms, as actor isolates already did.

## 1.9.0

### Minor Changes

- 6d6ac17: days isolates have more of Node, as Workers' `nodejs_compat` does: `node:assert`, `node:os`, `node:path`, `node:querystring`, `node:stream`, `node:stream/promises`, `node:string_decoder`, `node:timers` and `node:url`, a fuller `node:buffer` and `node:util`, and Node's own `node:events`. Every built-in also imports without `node:`, as packages such as OpenTelemetry import them.

  Actor bundles no longer fail on a Node built-in the isolates lack, such as `node:fs`: it imports with Node's export names, and using any of them throws by name, since packages often import such a module on a path they never take. In a `daysPool` test file, the code under test gets the app isolate's built-ins instead of the pool's own shims.

## 1.8.0

### Minor Changes

- 585d1f9: `node:sqlite` works in days app isolates deployed without a heap limit, such as the ones `daysPool` runs test files in. It opens in-memory databases with Node's statements, parameters, results and `serialize`/`deserialize`, so a test can keep its database in SQLite as it does under Node. An app held to a heap limit gets no databases, since SQLite's memory is outside the V8 heap the limit counts.

## 1.7.0

### Minor Changes

- cb6e77a: In a test file that `daysPool` runs, `useDays` runs the actors in the test file's own isolate instead of starting a host process. `vi.mock`, `vi.stubGlobal` and fake timers reach the actors, and every value between actors still goes through the codec. The pool also gives the isolate vitest's working directory.

  Packages that the pool runs outside vitest's module graph now load one file at a time, as Node loads them: a file two package entries share is one instance, a package that imports `vitest` gets the instance running the test, and a `require` of a built-in the isolate lacks throws only when it runs.

## 1.6.0

### Minor Changes

- 32b883d: Add `daysPool` in `@mekakucity/days/vitest-pool`, a vitest pool that runs each test file in an app isolate of `days --apps`. The code under test gets the isolate's web APIs and Node built-ins, as in production, while `vi.mock`, `__mocks__` files, `vi.fn`, `vi.stubGlobal`, fake timers, snapshots and console capture work as in Node. Packages that vitest runs outside its module graph are bundled one package at a time and run in the isolate.

  The vitest peer range narrows to 4.1, the version whose worker the pool bundles.

## 1.5.0

### Minor Changes

- aab4d97: `ref.<action>.runIdempotently({ key, windowMs }, ...args)` runs an action once per key. A run that returns keeps its result with its last commit; within `windowMs` (10 minutes by default) a call with the same key answers that result without running the action, and a run that throws keeps nothing. The key covers one action of one actor, and the same key with other arguments rejects with `ActorIdempotencyKeyError`. `@mekakucity/days` and `@mekakucity/durable-object` support it; a runtime opts in by overriding `ActorRuntime.invokeRefActionIdempotently`, whose default rejects the call. `@mekakucity/verify` checks it, and the three packages now need `@mekakucity/actors` 0.10.

## 1.4.0

### Minor Changes

- 8a9a941: Breaking: `days --apps` takes one config file, `days --apps <config.json>`, instead of flags. It holds `listen`, `admin`, and optionally `deployments`, `drainTimeoutMs` (milliseconds, where `--drain-timeout` took seconds) and `telemetry`. An unknown key fails at start.
- 92f1459: Breaking: `cloudflare:workers` in a `days --apps` app no longer exports `DurableObject` or `WorkflowEntrypoint`. They were empty classes, so a bundle that used Durable Objects or Workflows deployed and then failed when it called them. Such a bundle now fails to deploy; keep state in actors instead.
- 94311b1: Breaking: `days --apps --listen` takes a TCP address such as `0.0.0.0:8080` instead of a Unix socket path, so a reverse proxy on another host or container reaches the apps. `--admin` stays a Unix socket that only its owner can open.

## 1.3.0

### Minor Changes

- 298d36e: Breaking: timers replace scheduled detached messages. `this.asRef.<action>.schedule(options, ...args)` now returns a `Timer` value to store in an `@state` field: the field is the timer's name, assigning another timer replaces it, and `null` cancels it. A due timer runs its action, which clears the field unless it stored another timer there; a failed run is retried up to six times from 2 seconds. `ref.<action>.schedule(...).runDetached(...)` is gone, and `runDetached(...)` always sends at once.
- 5cd7f22: A `days --apps` deploy's `limits` take `actionMs`, an hour by default: an actor action that runs longer, awaiting included, fails and its actor starts again from its last commit. An action that awaits a promise nothing in its isolate can settle now fails the same way at once, instead of failing while keeping what it changed since its last commit.
- 50702db: Apps of `days --apps` can run actors. A deploy with `"state": "<file>"` runs the actors of `<dir>/actors.js`, each in its own isolate, and keeps them in that SQLite file, so they survive a redeploy and a restart. The app calls them through `appActorRuntime()` from the new `@mekakucity/days/app` entry, and `bundleActors` builds `actors.js`.
- 3b0a8d0: App isolates of `days --apps` can `fetch`. The host sends the request, verifying TLS certificates against the system's roots. Request and response bodies stream both ways at the pace the client reads, and a client that goes away aborts the request's `signal`, which drops the upstream connections it holds.
- 6445fd0: The days host gets an experimental app mode: `days --apps --listen <app.sock> --admin <admin.sock>` serves many Worker-style bundles from one process, each in its own isolate with web APIs, Node built-in subsets and `cloudflare:workers` `env`. The admin socket deploys, redeploys and removes apps over HTTP, and the app socket serves them over HTTP/1.1 or h2c.
- 128641a: A delivered message or timer run that the process stopped during runs again without repeating what it finished. `SqliteStore` journals each run: the actors its unfinished actions committed to go back to where those actions started, and calls and spawns that finished answer from the journal instead of running twice. Closing a runtime now leaves a delivery or timer run that was still going in the store for the next runtime, instead of dropping it as failed.
- 023bb66: `days --apps` takes `--deployments <file>`: it keeps the deployed apps, with their `env` and `state`, in that file, and a days started on the same file deploys them again. Requests sent before they load wait for them.
- b1fb0cd: `days --apps` drains on SIGTERM: it stops accepting connections, answers 503 to new requests, and exits once the requests in flight and the apps' running actor actions finish. `--drain-timeout <seconds>` bounds that wait.
- 44bcd81: A `days --apps` deploy takes `"actors": {"pool", "idleMs", "maxIsolates"}`, by default 4, 5 minutes and 128. An app's actor gives its isolate up once nothing ran in it for `idleMs`, or when `maxIsolates` actors have one and it was used longest ago; its next call loads it again from its last commit. `pool` sets how many isolates wait loaded for a new actor.
- e4174cb: A `days --apps` deploy takes `"limits": {"heapMb", "blockMs"}`, by default Workers' 128 MiB and 30 s, which hold the app's isolates, its actors' included, to a V8 heap size and to how long their JavaScript may run without awaiting. An app isolate that goes over is replaced by a fresh version of the same deploy, after a growing delay when it keeps going over; an actor isolate that goes over fails its running action, and the actor starts again from its last commit.
- 490e7bd: Actor isolates are app isolates with another entry: they have deno's web APIs, `fetch` and the `node:buffer`, `node:crypto`, `node:events` and `node:process` subsets, in tests and in `days --apps`. The actors of an app carry the app's `outbound` headers on their `fetch`, renewed with the app's, and see its `env` in `process.env`.

  On SIGTERM and on a redeploy, an app's actors now close once the app's requests in flight and their `waitUntil` work ended, instead of failing a request that was still calling them.

- 08d4e9f: A `days --apps` deploy takes `"outbound": [{"origin", "headers"}]`: days adds those headers to the app's requests to exactly that origin, where the app cannot read or override them, and drops them on a redirect to another origin. `PUT /apps/<name>/outbound` renews them in the running app without reloading it.
- 6f4091b: `DaysRuntime.start({ store })` picks where committed actors, named bindings and queued detached messages live. `MemoryStore` is the default and keeps the old behaviour. `SqliteStore` from `@mekakucity/days/sqlite` keeps them in a SQLite file, so a runtime started on the same file continues after a restart and delivers the messages the previous one left queued.
- de3e3f7: `days --apps --telemetry <url>` sends spans and logs to `url` as batches of JSON lines, in the columns of celld's telemetry. Each request gets a server span that continues the caller's `traceparent`, each actor action it calls and each `fetch` a span under it, and each console line a log under the span it ran in. `fetch` sends `traceparent` on.

### Patch Changes

- 7157074: `SqliteStore` no longer loses or repeats detached messages around a restart. An action's messages are written with its last commit instead of when the root call ends, a delivered message leaves the file with its action's last commit, and a second store that opens the same file throws.

## 1.2.0

### Minor Changes

- 6edca34: Test files that load the same actor modules share one bundle and one V8 snapshot, cached in the temp directory until a file the bundle was built from changes. Starting days for a test file goes from about 60 ms to about 7 ms after the first.
- 180905e: An action's cost no longer grows with the actor's state: days tells changed fields apart by reference, which `@mekakucity/actors` 0.8 allows because state changes by assignment only, and commits only those fields. Requires `@mekakucity/actors` 0.8.0 or later.
- 578cb74: Tests run faster: the host keeps isolates loaded ahead of use, and a test's end drops only the isolates of the actors that ran during it. Module-level variables are not actor state; an actor's isolate starts with freshly evaluated modules whenever days rebuilds it.
- c900dfb: Actor isolates start from a V8 snapshot of the evaluated actor modules, which cuts loading an isolate from about 16 ms to about 3 ms. Values made while a module evaluates are shared by every isolate; modules that leave a timer running at load fall back to evaluating in every isolate.

## 1.1.0

### Minor Changes

- 52bfe5e: `useDays({ context })` gives actors `this.ctx` from an `ActorContextProvider`, with its transaction hooks.

## 1.0.0

### Major Changes

- e22a892: Replace the in-memory runtime with `DaysRuntime`, which runs every actor in its own V8 isolate of a days host process. The host ships as prebuilt binaries for darwin-arm64, linux-x64 and linux-arm64 in the optional `@mekakucity/days-<platform>` packages.

  `InMemoryActorRuntime` and `@mekakucity/days/testing` are removed. In vitest, call `useDays({ entry })` from `@mekakucity/days/vitest` in a test file: each test runs on a copy of the file's `beforeAll` state, dropped afterwards. Actor isolates provide `structuredClone`, timers, `console`, `crypto.getRandomValues`/`randomUUID` and `TextEncoder`/`TextDecoder`; other `node:*` imports fail when the actors are bundled.

### Patch Changes

- 0ddc3a5: Run after-commit hooks registered before a segment commit once, right after that segment commits, so notifications emitted before a call to another actor, a spawn, a named lookup or a refresh reach subscribers before the action returns instead of all at once after its final commit.

  `@mekakucity/days`, `@mekakucity/durable-object` and `@mekakucity/verify` now require `@mekakucity/actors` 0.7.2 or later, because the runtimes call the new `ActorInvocationContext.afterSegmentCommit`.

## 0.5.0

### Minor Changes

- 2df7825: Add `InMemoryActorRuntime#fork()`, so a test harness can boot once and give each test a fresh child runtime without re-running boot. A fork copies an actor only when it first touches it, like a Durable Object cold load. The first fork freezes the parent and hands its pending detached deliveries to every fork. `InMemoryActorRuntime` is now `Disposable` and `AsyncDisposable`: disposing stops its delivery timers, drops deliveries that have not started, and makes later `run` calls throw; `await runtime[Symbol.asyncDispose]()` also waits for a delivery already running.

## 0.4.3

### Patch Changes

- b66083a: Add `orThrow` to `Actor.ofNamed(...)`: it returns the existing ref, or throws the caller's error (default `ActorNotFoundError`) when the actor does not exist.

  Runtimes now implement only `resolve` and keyed `spawn`, while the `ActorRefInit` class implements `orNull`, `orSpawn`, and `orThrow` once in core.

- 3b80ac8: Named lookups (`orNull`, `orSpawn` on an existing actor) now cache the actor's snapshot, matching the Durable Object runtime.

## 0.4.2

### Patch Changes

- 621cb51: Declare `sideEffects` so bundlers can drop unused imports of these packages. `@mekakucity/days` and `@mekakucity/durable-object` have none. `@mekakucity/actors` no longer installs `Symbol.metadata` when imported; TypeScript `tsc` users can opt in through `@mekakucity/actors/polyfill`.

## 0.4.1

### Patch Changes

- c4e62d0: Report the read `@state` field as an optional `key` on actor read observations; a read without `key` depends on the whole actor.
- c4e62d0: An action that leaves an actor's state unchanged no longer raises its version or emits an `onCommit` event, so a read-only call no longer makes later reads observe a new version. Holder, outbox and inbox bookkeeping for that action is still written, and `afterCommit` hooks still run with the current version and an empty `changed`.

## 0.4.0

### Minor Changes

- 009b1c4: Add actor read observation scopes, include the committed actor, version, and accumulated changed state fields in after-commit hooks, and expose a best-effort runtime commit feed for every persisted action version across both runtimes and their conformance suite.

## 0.3.0

### Minor Changes

- 2532358: Add augmentable, per-action actor context with caller and detached-origin propagation plus transaction hooks to the actor contract, in-memory runtime, and Durable Object runtime.

## 0.2.0

### Minor Changes

- c55eb11: Add the `@actor(id)` class decorator and make it required on every actor class. The id is the stable actor type id and replaces the class name (`@mekakucity/days`) and the `defineActorHost` key (`@mekakucity/durable-object`). The last class defined under an id wins and `console.warn` names the id and both classes, so Vite HMR and watch mode can re-evaluate a module; spawning, looking up or referencing an unregistered class or id throws `ActorRuntimeError` instead of building a reference without actions.

  `@state` and `@action` now record their members in decorator metadata when the class is defined, so `metadataFor(Type)` no longer needs an instance. This fixes Durable Object worker refs that had no action methods (`counter.add is not a function`) because the worker never constructs the actors it calls.

  Breaking: `@mekakucity/durable-object` removes `defineActorHost` and the test-only `allowUnregisteredTypes`; export `ActorHost` from the worker entry with `export { ActorHost } from "@mekakucity/durable-object"`. The verify suites decorate their actor classes, so they assert the new type ids.

- 0e29be3: Add `schedule({ after: { ms } })` and `schedule({ at: Date })` to actor-reference and self-reference actions; the returned object exposes only `runDetached`. A plain `runDetached` is the same as `schedule({ after: { ms: 0 } }).runDetached`. The delay counts from the commit that confirms the message, a rolled-back sender discards it, and messages to one target run by due time, then send order.

  `@mekakucity/days` now runs detached messages to different targets concurrently, keeping per-target order.

  `@mekakucity/durable-object` storage from 0.1.0 is incompatible when it contains queued inbox or outbox messages; drain queued detached messages before upgrading.

  Failed durable-object detached deliveries from a live actor are not retried automatically; the sending actor resends them when it next runs, and one failed row blocks its later rows. A collected actor retries its remaining release messages up to five times after 5, 8, 13, 21, and 34 seconds, then leaves its storage and holds in place if every retry fails.

  An in-flight durable-object inbox action uses per-message backstop alarms after 5, 8, 13, 21, and 34 seconds; after five wakes the runtime logs and leaves the inbox row without another alarm.

### Patch Changes

- a3a7178: Remove the `derived` decorator and expose actor class getters directly through references, where they recompute from the reference's current state snapshot. Update both runtime implementations and the conformance suite for the new getter surface.
- 3009fec: Add detached-only actor self references and conformance coverage for both runtimes.

  Fix the durable-object runtime throwing `ReferenceError: metadataFor is not defined` when an actor awaits an action on its own reference.

## 0.1.0

### Minor Changes

- bdbd5c7: Add the in-memory development runtime for `@mekakucity/actors` with segment-committing runtime runs, detached delivery, snapshot caching, and holder-protocol actor reference lifecycle management. Outbox entries become durable once their segment commits, so a spawn in a failed action survives if another actor committed a ref to it, and root-context sends are dropped when the root fails.
