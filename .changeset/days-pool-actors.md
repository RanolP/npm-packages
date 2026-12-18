---
"@mekakucity/days": minor
---

In a test file that `daysPool` runs, `useDays` runs the actors in the test file's own isolate instead of starting a host process. `vi.mock`, `vi.stubGlobal` and fake timers reach the actors, and every value between actors still goes through the codec. The pool also gives the isolate vitest's working directory.

Packages that the pool runs outside vitest's module graph now load one file at a time, as Node loads them: a file two package entries share is one instance, a package that imports `vitest` gets the instance running the test, and a `require` of a built-in the isolate lacks throws only when it runs.
