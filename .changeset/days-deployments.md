---
"@mekakucity/days": minor
---

`days --apps` takes `--deployments <file>`: it keeps the deployed apps, with their `env` and `state`, in that file, and a days started on the same file deploys them again. Requests sent before they load wait for them.
