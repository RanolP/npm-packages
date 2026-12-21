---
"@mekakucity/days": patch
---

The vitest pool resolves packages outside vitest's module graph with the conditions that `--conditions` in the project's `execArgv` adds, as Node does. Before, a project that ran React Server Components with `execArgv: ["--conditions=react-server"]` loaded React's client build in the isolate and failed with "The \"react-server\" condition must be enabled".

A test file in the pool can import `@mekakucity/days` itself, such as for `DaysRuntime`. Its import loaded esbuild, which a days isolate cannot run, for `bundleActors`; esbuild now loads when `bundleActors` runs.
