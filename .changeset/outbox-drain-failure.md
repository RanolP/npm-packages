---
"@mekakucity/durable-object": patch
---

Reject the invoke waiting on delivery when the outbox drain itself fails on a storage error, instead of leaving it to hang until the handler's budget runs out.
