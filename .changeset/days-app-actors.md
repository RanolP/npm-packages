---
"@mekakucity/days": minor
---

Apps of `days --apps` can run actors. A deploy with `"state": "<file>"` runs the actors of `<dir>/actors.js`, each in its own isolate, and keeps them in that SQLite file, so they survive a redeploy and a restart. The app calls them through `appActorRuntime()` from the new `@mekakucity/days/app` entry, and `bundleActors` builds `actors.js`.
