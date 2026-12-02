# katsudou execution model

Design goal: app code gets the experience of a short-lived node process, while the runtime is a carefully carved V8, not node.

## Contract for app code

- Code is written as if every invocation ran in a short-lived node process: start, handle the request, exit.
- An invocation has no side effect another invocation can observe, except through storage. katsudou enforces this: module globals, the class instance and timers never carry over from one invocation to the next.
- How katsudou provides a fresh heap cheaply (snapshot restore, fresh isolate) is an implementation choice; app code may not depend on it.
- Inside one process the usual node concurrency applies: while one invocation awaits outgoing I/O, another may run.

## What the runtime guarantees

Rules R1-R7 in `src/durable.rs`, match celld 0.5.1 observed behaviour:
- Calls enter only between event-loop turns, so a microtask-only await never interleaves.
- Writes commit at every turn boundary, and before any egress (stub call, fetch, reply).
- A throw does not roll storage back.
- `transactionSync` is a SAVEPOINT.

## Lifecycle, cap, lock and fallback

- Every Stateful Actor invocation (fetch, RPC, alarm) runs in a fresh V8 heap. A worker fetch does the same. The heap is restored from one bootstrap-only startup snapshot (deno_core extensions, node polyfills, katsudou globals; no bundle code, and no vars or assets, which are read after restore), then the bundle's module is evaluated in that heap. A module-level `Date.now()`, `crypto.randomUUID()`, `Math.random()`, `performance.now()`/`timeOrigin` or `process.hrtime()` is therefore that invocation's value, and a module-level counter starts from its initial value every time. A V8 code cache keeps the evaluation cheap: it is kept in process memory per (module specifier, SHA-256 of its source), at most 64 entries, least recently used evicted first.
- The reply is sent when the handler returns. The heap then stays alive until its event loop drains, so `setTimeout` and `waitUntil` work still run after the reply. It is disposed at the invocation cap (30 s; `KATSUDOU_INVOCATION_CAP_MS` overrides it in debug builds only). Disposal kills any timer still pending and releases every lock the heap holds.
- `Katsudou.lock(key)` resolves to `{ release() }`. Grants are FIFO per (actor, key). `release()` is idempotent. A lock never released is released when the invocation's heap is disposed. Taking a key the same invocation already holds rejects with `katsudou lock already held by this invocation: <key>`.
- The snapshot is built once per process, in a child process (the binary re-run with a hidden `__snapshot` argument, because V8 aborts the whole process on a heap it cannot serialize). No lock is held while it builds; concurrent first invocations share the one build. V8 shares one read-only heap per process and aborts when isolates from the default snapshot and from a custom one are mixed, so the mode is decided once: every heap of the process waits for that outcome and then uses the snapshot, or all use cold heaps.
- Fallback: if the child fails, or does not finish within 30 s (`KATSUDOU_SNAPSHOT_DEADLINE_MS` overrides it in debug builds only), it is killed and katsudou logs `snapshot unavailable (<reason>)` once per process; every heap of the process is then cold (full bootstrap, then the module). Behaviour is the same; only the cost differs. The first invocations of a process wait for the build, at most the deadline; after that nothing waits on it, and a slow build never blocks a bundle that is already running. A bundle with a top-level `setInterval` or pending op is fine, because the bundle is never part of the snapshot.
- Cost (debug build, fixture bundle, median of 20 heaps): cold 16.4 ms; before (module baked into a per-bundle snapshot) 3.4 ms, but with frozen module state; now 13.4 ms.

## Naming

The unit katsudou runs per (app, class, id) is a Stateful Actor. "Durable Object" names only the Cloudflare API surface (`ctx.storage`, stubs) and the `@mekakucity/durable-object` library.
