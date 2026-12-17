---
"@mekakucity/days": minor
---

A delivered message or timer run that the process stopped during runs again without repeating what it finished. `SqliteStore` journals each run: the actors its unfinished actions committed to go back to where those actions started, and calls and spawns that finished answer from the journal instead of running twice. Closing a runtime now leaves a delivery or timer run that was still going in the store for the next runtime, instead of dropping it as failed.
