---
"@mekakucity/days": major
---

Replace the in-memory runtime with the katsudou host, a V8 actor host for `@mekakucity/actors`.

`InMemoryActorRuntime` and `@mekakucity/days/testing` are removed. The package source is now the katsudou host skeleton; the host features and prebuilt binaries land in the following releases.
