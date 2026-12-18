---
"@mekakucity/days": minor
---

days isolates have more of Node, as Workers' `nodejs_compat` does: `node:assert`, `node:os`, `node:path`, `node:querystring`, `node:stream`, `node:stream/promises`, `node:string_decoder`, `node:timers` and `node:url`, a fuller `node:buffer` and `node:util`, and Node's own `node:events`. Every built-in also imports without `node:`, as packages such as OpenTelemetry import them.

Actor bundles no longer fail on a Node built-in the isolates lack, such as `node:fs`: it imports with Node's export names, and using any of them throws by name, since packages often import such a module on a path they never take. In a `daysPool` test file, the code under test gets the app isolate's built-ins instead of the pool's own shims.
