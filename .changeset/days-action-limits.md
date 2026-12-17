---
"@mekakucity/days": minor
---

A `days --apps` deploy's `limits` take `actionMs`, an hour by default: an actor action that runs longer, awaiting included, fails and its actor starts again from its last commit. An action that awaits a promise nothing in its isolate can settle now fails the same way at once, instead of failing while keeping what it changed since its last commit.
