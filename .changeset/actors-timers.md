---
"@mekakucity/actors": minor
"@mekakucity/days": minor
"@mekakucity/durable-object": minor
"@mekakucity/verify": minor
---

Breaking: timers replace scheduled detached messages. `this.asRef.<action>.schedule(options, ...args)` now returns a `Timer` value to store in an `@state` field: the field is the timer's name, assigning another timer replaces it, and `null` cancels it. A due timer runs its action, which clears the field unless it stored another timer there; a failed run is retried up to six times from 2 seconds. `ref.<action>.schedule(...).runDetached(...)` is gone, and `runDetached(...)` always sends at once.
