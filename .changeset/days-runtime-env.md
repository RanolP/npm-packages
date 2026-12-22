---
"@mekakucity/days": minor
---

`DaysRuntime.start` takes `env`, the actors' `process.env` and `cloudflare:workers` `env`, as a deploy's `env` gives an app's actors. A dev server that runs an app's actors on a days host hands them its settings this way. The host reads it from `DAYS_ACTOR_ENV` in its environment, not from its command line, which other users of the machine can list.
