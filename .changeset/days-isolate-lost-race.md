---
"@mekakucity/days": patch
---

An actor whose isolate went over its limits loads again in a fresh isolate. The host sent the failed action's answer before it stopped taking lines, so the runtime's next line, which loads the actor again, could reach the isolate being dropped and fail the call after it. The host now stops taking lines first, and the runtime runs again any invoke that did not run in a dropped isolate, the one that loads the actor included.
