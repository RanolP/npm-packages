---
"@mekakucity/days": minor
---

Actor isolates are app isolates with another entry: they have deno's web APIs, `fetch` and the `node:buffer`, `node:crypto`, `node:events` and `node:process` subsets, in tests and in `days --apps`. The actors of an app carry the app's `outbound` headers on their `fetch`, renewed with the app's, and see its `env` in `process.env`. Every actor isolate evaluates the actor bundle instead of starting from a snapshot of it.

On SIGTERM and on a redeploy, an app's actors now close once the app's requests in flight and their `waitUntil` work ended, instead of failing a request that was still calling them.
