---
"@mekakucity/days": minor
---

A deploy's `limits.heapMb` counts the memory of an isolate's ArrayBuffers and WebAssembly memories together with its V8 heap, as Workers' memory limit does. Before, they lived outside the heap the limit counted, so an app could hold any amount of them. An isolate that goes over is replaced as before, and a buffer nothing holds counts until the garbage collector frees it.
