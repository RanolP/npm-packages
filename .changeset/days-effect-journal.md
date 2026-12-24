---
"@mekakucity/days": minor
---

A detached delivery or timer run journals its actions' outside effects: every `fetch`, with its whole response, and the clock and random values the actions read (`Date`, `performance.now`, `Math.random`, `crypto.getRandomValues`, `crypto.randomUUID`). A run that goes again after a restart replays them, so it sees what the first run saw and sends no request twice, until its code asks for something the first run did not; from there it runs for real. Each request of such a run carries an `idempotency-key` header, unless the app set one, which stays the same when a timer's run is retried, so a server that keeps idempotency keys acts on it once. The key includes a random identity each store takes when it is made, and each firing of a timer takes a random run, so runs of two stores, or two firings of a field, never share a key. A custom `DaysStore` now keeps an `identity` for its life, and a fork takes a new one.

Such a fetch also retries in place, with the same key, before the action sees a failure that may pass: a request that got no response, by default, when sending it again is safe (an idempotent method, or an `idempotency-key` the app set), and the response statuses `DaysRuntime.start({ fetchRetry: { statuses } })` names, for any method, after the wait `retry-after` asks for. `fetchRetry.retries` caps the retries, 3 by default.

So that a rerun sees what the first run saw, each action of such a run starts in a fresh actor isolate, every isolate evaluates the actor modules with the same clock and `Math.random` values, fixed when the bundle is built, while `crypto` values stay live, and a weak reference made during the run holds its target until the run ends, while finalizers wait until no run is open.

An app of `days --apps` sets the same policy with its deploy's `actors.fetchRetry`.

A rerun also fires the action's `setTimeout` timers that fired before, in the order they and the requests completed, without waiting for them again, so code that raced a request against a timer sees the same winner. A response body over 64 KiB is kept in its own journal row, read only when a rerun reaches it. The journal keeps responses unencrypted in the store until the run ends, and a journaled fetch reads its whole response, so its body does not stream. A rerun that asks for something the stopped run did not journals where it went its own way, so a run after it replays what it saw.

`DaysRuntime.start({ replayCheck: true })`, which `useDays` turns on outside the days vitest pool, runs each top-level action of such a run again in a fresh isolate on what it recorded, without anything going out, and throws from `drop()` and disposal how a rerun differed, such as a key `crypto.subtle` made from randomness the journal does not capture. A test then fails on what a restart would have replayed differently.
