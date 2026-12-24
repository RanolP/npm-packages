---
"@mekakucity/days": minor
---

A deploy's `limits.blockMs` counts the CPU time an isolate's JavaScript uses without awaiting, as Workers counts CPU time, instead of the time that passes. Time a run waits, such as for the disk in a synchronous call, no longer counts, so a slow disk does not stop an app that computes little.
