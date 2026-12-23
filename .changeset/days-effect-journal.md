---
"@mekakucity/days": minor
---

A detached delivery or timer run journals its actions' outside effects: every `fetch`, with its whole response, and the clock and random values the actions read (`Date`, `performance.now`, `Math.random`, `crypto.getRandomValues`, `crypto.randomUUID`). A run that goes again after a restart replays them, so it sees what the first run saw and sends no request twice, until its code asks for something the first run did not; from there it runs for real. Each request of such a run carries an `idempotency-key` header, unless the app set one, which stays the same when a timer's run is retried, so a server that keeps idempotency keys acts on it once.
