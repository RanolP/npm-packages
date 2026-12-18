---
"@mekakucity/actors": minor
"@mekakucity/days": minor
"@mekakucity/durable-object": minor
"@mekakucity/verify": minor
---

`ref.<action>.runIdempotently({ key, windowMs }, ...args)` runs an action once per key. A run that returns keeps its result with its last commit; within `windowMs` (10 minutes by default) a call with the same key answers that result without running the action, and a run that throws keeps nothing. The key covers one action of one actor, and the same key with other arguments rejects with `ActorIdempotencyKeyError`. `@mekakucity/days` and `@mekakucity/durable-object` support it; a runtime opts in by overriding `ActorRuntime.invokeRefActionIdempotently`, whose default rejects the call. `@mekakucity/verify` checks it, and the three packages now need `@mekakucity/actors` 0.10.
