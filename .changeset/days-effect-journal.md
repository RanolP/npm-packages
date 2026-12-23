---
"@mekakucity/days": minor
---

A detached delivery or timer run journals its actions' outside effects: every `fetch`, with its whole response, and the clock and random values the actions read (`Date`, `performance.now`, `Math.random`, `crypto.getRandomValues`, `crypto.randomUUID`). A run that goes again after a restart replays them, so it sees what the first run saw and sends no request twice, until its code asks for something the first run did not; from there it runs for real. Each request of such a run carries an `idempotency-key` header, unless the app set one, which stays the same when a timer's run is retried, so a server that keeps idempotency keys acts on it once.

Such a fetch also retries in place, with the same key, before the action sees a failure that may pass: a request that got no response, by default, and the response statuses `DaysRuntime.start({ fetchRetry: { statuses } })` names, after the wait `retry-after` asks for. `fetchRetry.retries` caps the retries, 3 by default.

So that a rerun sees what the first run saw, each action of such a run starts in a fresh actor isolate, every isolate evaluates the actor modules with the same clock and random values, fixed when the bundle is built, and a weak reference made during the run holds its target until the run ends, while finalizers wait until no run is open.

An app of `days --apps` sets the same policy with its deploy's `actors.fetchRetry`.

A rerun also fires the action's `setTimeout` timers that fired before, in the order they and the requests completed, without waiting for them again, so code that raced a request against a timer sees the same winner. A response body over 64 KiB is kept in its own journal row, read only when a rerun reaches it.

`DaysRuntime.start({ replayCheck: true })`, which `useDays` turns on outside the days vitest pool, runs each top-level action of such a run again in a fresh isolate on what it recorded, without anything going out, and throws from `drop()` and disposal how a rerun differed, such as a key `crypto.subtle` made from randomness the journal does not capture. A test then fails on what a restart would have replayed differently.
