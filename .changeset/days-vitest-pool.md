---
"@mekakucity/days": minor
---

Add `daysPool` in `@mekakucity/days/vitest-pool`, a vitest pool that runs each test file in an app isolate of `days --apps`. The code under test gets the isolate's web APIs and Node built-ins, as in production, while `vi.mock`, `__mocks__` files, `vi.fn`, `vi.stubGlobal`, fake timers, snapshots and console capture work as in Node. Packages that vitest runs outside its module graph are bundled one package at a time and run in the isolate.

The vitest peer range narrows to 4.1, the version whose worker the pool bundles.
