---
"@mekakucity/days": major
---

Replace the in-memory runtime with `DaysRuntime`, which runs every actor in its own V8 isolate of a days host process. The host ships as prebuilt binaries for darwin-arm64, linux-x64 and linux-arm64 in the optional `@mekakucity/days-<platform>` packages.

`InMemoryActorRuntime` and `@mekakucity/days/testing` are removed. In vitest, call `useDays({ entry })` from `@mekakucity/days/vitest` in a test file: each test runs on a copy of the file's `beforeAll` state, dropped afterwards. Actor isolates provide `structuredClone`, timers, `console`, `crypto.getRandomValues`/`randomUUID` and `TextEncoder`/`TextDecoder`; other `node:*` imports fail when the actors are bundled.
