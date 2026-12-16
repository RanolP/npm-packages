# @mekakucity/days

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
