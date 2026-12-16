---
"@mekakucity/days": minor
---

App isolates of `days --apps` can `fetch`. The host sends the request, verifying TLS certificates against the system's roots. Request and response bodies stream both ways at the pace the client reads, and a client that goes away aborts the request's `signal`, which drops the upstream connections it holds.
