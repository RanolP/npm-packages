---
"@mekakucity/days": patch
---

`SqliteStore` no longer loses or repeats detached messages around a restart. An action's messages are written with its last commit instead of when the root call ends, a delivered message leaves the file with its action's last commit, and a second store that opens the same file throws.
