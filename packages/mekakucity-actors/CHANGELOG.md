# @mekakucity/actors

## 0.12.0

### Minor Changes

- a2805da: A timer whose action throws an error named `NonRetryableError` is cleared from its field instead of retried, since running the same action again cannot succeed. `retryTimer` takes the error as its third argument and returns `null` for such an error; `isNonRetryableError` tells which errors those are. `@mekakucity/verify` checks it, and `@mekakucity/days`, `@mekakucity/durable-object` and `@mekakucity/verify` now need `@mekakucity/actors` 0.12.

## 0.11.0

### Minor Changes

- 8162aee: The read an action call reports carries `changes: { since, fields }`: the callee's version when the call started to run, and every `@state` field the call's commits changed on the way to the reply's version. A reader that holds the actor at `since`, such as a page that read one field before a mutation, can tell whether that field moved without seeing the commits, which on `@mekakucity/days` and `@mekakucity/durable-object` run in the called actor's own host. A call answered from an idempotency key or a journal without running reports no `changes`. `@mekakucity/verify` checks it, and the three packages now need `@mekakucity/actors` 0.11.

## 0.10.0

### Minor Changes

- aab4d97: `ref.<action>.runIdempotently({ key, windowMs }, ...args)` runs an action once per key. A run that returns keeps its result with its last commit; within `windowMs` (10 minutes by default) a call with the same key answers that result without running the action, and a run that throws keeps nothing. The key covers one action of one actor, and the same key with other arguments rejects with `ActorIdempotencyKeyError`. `@mekakucity/days` and `@mekakucity/durable-object` support it; a runtime opts in by overriding `ActorRuntime.invokeRefActionIdempotently`, whose default rejects the call. `@mekakucity/verify` checks it, and the three packages now need `@mekakucity/actors` 0.10.

## 0.9.0

### Minor Changes

- 298d36e: Breaking: timers replace scheduled detached messages. `this.asRef.<action>.schedule(options, ...args)` now returns a `Timer` value to store in an `@state` field: the field is the timer's name, assigning another timer replaces it, and `null` cancels it. A due timer runs its action, which clears the field unless it stored another timer there; a failed run is retried up to six times from 2 seconds. `ref.<action>.schedule(...).runDetached(...)` is gone, and `runDetached(...)` always sends at once.

## 0.8.0

### Minor Changes

- ef9425f: State changes by assignment only: `@state` deep-freezes every value assigned to it, so changing a state value in place throws `TypeError`. Runtimes can now tell changed fields apart by reference, through the new `readState` runtime helper. `deepFreeze` leaves ArrayBuffer views writable instead of throwing on them. The conformance suite checks that in-place changes throw.

## 0.7.2

### Patch Changes

- 0ddc3a5: Run after-commit hooks registered before a segment commit once, right after that segment commits, so notifications emitted before a call to another actor, a spawn, a named lookup or a refresh reach subscribers before the action returns instead of all at once after its final commit.

  `@mekakucity/days`, `@mekakucity/durable-object` and `@mekakucity/verify` now require `@mekakucity/actors` 0.7.2 or later, because the runtimes call the new `ActorInvocationContext.afterSegmentCommit`.

## 0.7.1

### Patch Changes

- de160b7: Preserve transaction hook registration ordering when overlapping nested actor invocations finish out of order.

## 0.7.0

### Minor Changes

- d86dc03: Support private durable state with TC39 private accessors such as `@state accessor #items`. Private state participates in snapshots, rollback, versioning, and change detection without appearing on `ActorRef` values or read observations.

## 0.6.1

### Patch Changes

- 2df7825: `actorClassOrThrow` from `@mekakucity/actors/runtime` now returns `ActorConstructor<Actor<unknown, unknown>>` instead of `Function`, so callers construct the class without a cast.

## 0.6.0

### Minor Changes

- b66083a: Add `orThrow` to `Actor.ofNamed(...)`: it returns the existing ref, or throws the caller's error (default `ActorNotFoundError`) when the actor does not exist.

  Runtimes now implement only `resolve` and keyed `spawn`, while the `ActorRefInit` class implements `orNull`, `orSpawn`, and `orThrow` once in core.

## 0.5.0

### Minor Changes

- 621cb51: Declare `sideEffects` so bundlers can drop unused imports of these packages. `@mekakucity/days` and `@mekakucity/durable-object` have none. `@mekakucity/actors` no longer installs `Symbol.metadata` when imported; TypeScript `tsc` users can opt in through `@mekakucity/actors/polyfill`.

### Patch Changes

- 3baa6fa: Document the actor statics that wrap `Actor.ofNamed`: a lookup (`Gathering.ofId(id)`), a static constructor (`Gathering.create(input)`) and a singleton (`Directory.ofMain()`).

## 0.4.1

### Patch Changes

- c4e62d0: Report the read `@state` field as an optional `key` on actor read observations; a read without `key` depends on the whole actor.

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

- a3a7178: Remove the `derived` decorator and expose actor class getters directly through references, where they recompute from the reference's current state snapshot. Update both runtime implementations and the conformance suite for the new getter surface.
- 0e29be3: Add `schedule({ after: { ms } })` and `schedule({ at: Date })` to actor-reference and self-reference actions; the returned object exposes only `runDetached`. A plain `runDetached` is the same as `schedule({ after: { ms: 0 } }).runDetached`. The delay counts from the commit that confirms the message, a rolled-back sender discards it, and messages to one target run by due time, then send order.

  `@mekakucity/days` now runs detached messages to different targets concurrently, keeping per-target order.

  `@mekakucity/durable-object` storage from 0.1.0 is incompatible when it contains queued inbox or outbox messages; drain queued detached messages before upgrading.

  Failed durable-object detached deliveries from a live actor are not retried automatically; the sending actor resends them when it next runs, and one failed row blocks its later rows. A collected actor retries its remaining release messages up to five times after 5, 8, 13, 21, and 34 seconds, then leaves its storage and holds in place if every retry fails.

  An in-flight durable-object inbox action uses per-message backstop alarms after 5, 8, 13, 21, and 34 seconds; after five wakes the runtime logs and leaves the inbox row without another alarm.

- 3009fec: Add detached-only actor self references and conformance coverage for both runtimes.

  Fix the durable-object runtime throwing `ReferenceError: metadataFor is not defined` when an actor awaits an action on its own reference.

## 0.1.0

### Minor Changes

- 3b6e7c9: Add the runtime-independent actor contract with AsyncLocalStorage-scoped `runtime.run`, typed references, and Effect integration. `@mekakucity/actors/runtime` exports the holder protocol (`actorHolder`, `messageHolder`, `txHolder`, `frameHolder`, `NAMED_ROOT`, `HolderOp`, `applyHolderOp`, `diffHeldRefs`) that runtimes use to track which holders keep an anonymous actor reference alive.
