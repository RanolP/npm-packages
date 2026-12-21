---
"@mekakucity/days": patch
---

An app of `days --apps` that imports a Node built-in without `node:`, such as `path` or `events`, deploys again. The module loader looked those names up as they were written, found no module and failed the deploy; it now loads them as their `node:` forms, as actor isolates already did.
