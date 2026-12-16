---
"@mekakucity/days": minor
---

`DaysRuntime.start({ store })` picks where committed actors, named bindings and queued detached messages live. `MemoryStore` is the default and keeps the old behaviour. `SqliteStore` from `@mekakucity/days/sqlite` keeps them in a SQLite file, so a runtime started on the same file continues after a restart and delivers the messages the previous one left queued.
