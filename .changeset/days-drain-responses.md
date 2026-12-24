---
"@mekakucity/days": patch
---

On SIGTERM, days sends the rest of every response to its client before it exits. It exited once the apps had answered, so a client still reading a response, such as a large one, got it cut short.
