---
"@mekakucity/days": minor
---

Test files that load the same actor modules share one bundle and one V8 snapshot, cached in the temp directory until a file the bundle was built from changes. Starting days for a test file goes from about 60 ms to about 7 ms after the first.
