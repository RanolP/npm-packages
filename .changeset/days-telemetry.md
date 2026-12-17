---
"@mekakucity/days": minor
---

`days --apps --telemetry <url>` sends spans and logs to `url` as batches of JSON lines, in the columns of celld's telemetry. Each request gets a server span that continues the caller's `traceparent`, each actor action it calls and each `fetch` a span under it, and each console line a log under the span it ran in. `fetch` sends `traceparent` on.
