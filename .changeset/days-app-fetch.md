---
"@mekakucity/days": minor
---

App isolates of `days --apps` can `fetch`. The host sends the request, verifying TLS certificates against the system's roots, and the response body streams in as it arrives. App responses stream to the controller too, as a head, body chunks and an end line, and slow down to the pace the controller reads stdout, and the controller can abort a request, which aborts its `signal` and drops the upstream connections it holds.
