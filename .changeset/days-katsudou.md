---
"@mekakucity/days": major
---

Replace the in-memory runtime with katsudou, a V8 actor host shipped as prebuilt binaries for darwin-arm64, linux-x64 and linux-arm64 (`@mekakucity/days-<platform>` optional packages).

`InMemoryActorRuntime` and `@mekakucity/days/testing` are removed. Tests now run inside the host: add `katsudouPool({ apps })` from `@mekakucity/days/vitest-pool` as the vitest `pool` and set `server.deps.external` to `[/mekakucity-actors/]` so `@mekakucity/actors` resolves to the one copy the bundle uses. The `katsudou` bin starts the host.
