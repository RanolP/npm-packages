# Test runner (design draft)

Status: draft, 2026-12-03. Nothing here is built yet.

## Goal

Tests run on the same runtime as production. The host that serves Stateful Actors in production also runs the test files, so a test sees the same fresh heap per invocation, the same commit and rollback rules, and the same journaled clock and randomness.

This host replaces the in-process `InMemoryActorRuntime`. It ships under the existing package name `@mekakucity/days` as a major release; `InMemoryActorRuntime` and `@mekakucity/days/testing` are removed in that release.

## Steps

1. **Actor binding for the test isolate.** The isolate that runs a test file can call `Actor.spawn`, `Actor.resolve` and actions through the same `op_k_actor_*` ops an actor uses. Today only actors have this binding.
2. **Storage fork.** In test mode the host keeps its storage (intent DB, actor stores and file overlays, scratch directories) under a temporary directory. A booted state can be copied, the host switches to the copy, and dropping the copy switches back.
3. **Vitest pool.** A vitest custom pool starts the host and runs vitest's worker inside it.
4. **Conformance suite.** The current days tests become a suite of the `@mekakucity/actors` contract and run through the pool.
5. **Release.** The host is published with prebuilt binaries per platform as `@mekakucity/days` 1.0.0.

## Vitest pool

Vitest 4.1.12 accepts a custom pool as `pool: { name, createPoolWorker(options) }`. `createPoolWorker` returns a `PoolWorker` with `on`, `off`, `send`, `deserialize`, `start` and `stop`; vitest wraps it in a birpc channel and drives it with `start`, `run`, `collect` and `stop` requests.

- **Host side** (node, in the vitest process): `start` spawns the host binary in test mode, `send` writes a frame to it, `on('message')` reads frames back, `stop` ends the process. One host process per pool worker, so test files that vitest runs in parallel never share storage.
- **Worker side** (inside the host): the host evaluates vitest's `vitest/worker` `init()` in the test isolate. Test modules arrive through vitest's module runner, which calls `rpc.fetch` back to the vite server, so the host never transforms TypeScript itself.

The worker side imports `node:vm`, `node:module`, `node:timers`, `node:timers/promises`, `node:util`, `node:perf_hooks`, `node:fs` and `node:path`, evaluates code with `vm.runInThisContext`, loads externals with `import(file)`, and uses `process.memoryUsage`, `process.env` and `process.exit`. The node compat layer has to cover each of these in the test isolate.

Cloudflare's `@cloudflare/vitest-pool-workers` 0.23.0 takes the same shape for workerd: one runtime instance per project, and a module fallback service that resolves any module the runtime cannot find through vite.

## Isolation between tests

Boot runs once per test file: module top level and `beforeAll` write to the file's base storage. The pool forks that base before every test and drops the copy when the test ends, so no test can see another test's writes. A test does not call `fork()` itself; days today leaves that call to the test. Each test file starts from empty storage.

## Decisions

- **Frames** between the pool and the host are V8-serialized (`Deno.core.serialize`), matching the structured clone vitest's own fork pool uses.
- **Journaling** covers the actor invocations a test starts, not the test isolate itself. A test that needs a fixed clock uses vitest's fake timers.
- **Test hooks** `evictSnapshotCache` and `lastActionReply` are dropped without a replacement. The conformance suite checks the public contract only.
- **Platforms** with a prebuilt binary in 1.0.0: darwin-arm64, linux-x64 and linux-arm64.

## Risks

- `createPoolWorker` and `vitest/worker` `init()` are marked experimental, so a vitest minor can break the pool. Pin the supported vitest range.
- Vitest's birpc channel has no call timeout. If the host dies, the pool must fail the run itself, or vitest waits forever.
- Vitest installs uncaught-error hooks and captures timers before user code runs. How these interact with journaled timers is unverified.
