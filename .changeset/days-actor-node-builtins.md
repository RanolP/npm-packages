---
"@mekakucity/days": patch
---

Actor bundles get `node:util` and `node:async_hooks` from the isolate, as every other built-in, so a default import of either, or `util.inspect`, bundles. `bundleActors` used to swap in two smaller modules from before actor isolates had the app isolate's built-ins, and esbuild refused imports those lacked, such as the ones a Vite build emits.
