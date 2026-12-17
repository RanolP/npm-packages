---
"@mekakucity/days": minor
---

A `days --apps` deploy takes `"actors": {"pool", "idleMs", "maxIsolates"}`, by default 4, 5 minutes and 256. An app's actor gives its isolate up once nothing ran in it for `idleMs`, or when `maxIsolates` actors have one and it was used longest ago; its next call loads it again from its last commit. `pool` sets how many isolates wait loaded for a new actor.
