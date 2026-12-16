---
"@mekakucity/days": minor
---

Tests run faster: the host keeps isolates loaded ahead of use, and a test's end drops only the isolates of the actors that ran during it. Module-level variables are not actor state; an actor's isolate starts with freshly evaluated modules whenever days rebuilds it.
