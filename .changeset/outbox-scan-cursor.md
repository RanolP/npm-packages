---
"@mekakucity/durable-object": patch
---

Read the first outbox row without leaving a storage list cursor open, which made the next write fail with "database is locked" on SQLite-backed storage.
