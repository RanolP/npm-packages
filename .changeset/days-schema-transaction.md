---
"@mekakucity/days": patch
---

A SQLite store makes its schema in one transaction, whole or not at all, so opening a new state file waits for the disk once instead of once per table. On a slow disk the many waits could run an app's actor start past its deploy's `blockMs`.
