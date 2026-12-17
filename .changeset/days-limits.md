---
"@mekakucity/days": minor
---

A `days --apps` deploy takes `"limits": {"heapMb", "blockMs"}`, which hold the app's isolates, its actors' included, to a V8 heap size and to how long their JavaScript may run without awaiting. An app isolate that goes over is replaced by a fresh version of the same deploy; an actor isolate that goes over fails its running action, and the actor starts again from its last commit.
