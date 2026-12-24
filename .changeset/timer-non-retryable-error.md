---
"@mekakucity/actors": minor
"@mekakucity/days": minor
"@mekakucity/durable-object": minor
"@mekakucity/verify": minor
---

A timer whose action throws an error named `NonRetryableError` is cleared from its field instead of retried, since running the same action again cannot succeed. `retryTimer` takes the error as its third argument and returns `null` for such an error; `isNonRetryableError` tells which errors those are. `@mekakucity/verify` checks it, and `@mekakucity/days`, `@mekakucity/durable-object` and `@mekakucity/verify` now need `@mekakucity/actors` 0.12.
