# @mekakucity/actors

`@mekakucity/actors` defines the runtime-independent contract for TypeScript actors. It provides the `Actor` base class, typed references, decorators, Effect integration, and the abstract `ActorRuntime` API. Applications choose a runtime explicitly and scope it with `runtime.run(...)`.

## Install the contract and a runtime

Install this package with a runtime implementation. `@mekakucity/days` runs actors for tests, each in its own V8 isolate.

```sh
pnpm add @mekakucity/actors @mekakucity/days
```

The core package does not require Effect. Install the optional peer dependency when importing `@mekakucity/actors/effect`.

```sh
pnpm add effect
```

## Run actor operations inside a runtime

Create one runtime and open its transaction context with `runtime.run(...)`. The call establishes the AsyncLocalStorage scope and commits actor actions in segments. A failed run discards only its uncommitted work; segments committed before the failure stay, so the caller can retry from that state.

```ts
import { Actor, action, actor, state } from "@mekakucity/actors";
import { DaysRuntime } from "@mekakucity/days";

@actor("counter")
class Counter extends Actor<Counter, { initial: number }> {
  @state accessor value = this.input.initial;

  @action async add(amount: number): Promise<number> {
    this.value += amount;
    return this.value;
  }
}

// days bundles the modules that define the actors into its actor isolates.
const runtime = await DaysRuntime.start({ entries: ["./src/counter.ts"] });

await runtime.run(async () => {
  const counter = await Actor.spawn(Counter, { initial: 0 });
  await counter.add(2);
  console.log(counter.value); // 2
});
```

Every actor class needs `@actor(id)`. The id is the actor's stable type id: runtimes store and route actors by it, so renaming the class or minifying the bundle is safe, while changing the id orphans actors already stored under the old one. `@actor` registers the class when its module is evaluated, together with its `@state` fields and `@action` methods, so a process that only calls an actor can build a full reference without ever constructing the actor. When a second class is defined under an id that is already bound, the later definition wins and `console.warn` names the id and both classes; this keeps Vite HMR and watch mode working, but two distinct actors that accidentally share an id silently route to the later one. Spawning or looking up a class without `@actor` throws `ActorRuntimeError` naming the class.

TypeScript's `tsc` decorator emit requires `Symbol.metadata`. Import the opt-in polyfill once, before defining any actor class:

```ts
import "@mekakucity/actors/polyfill";
```

esbuild, Babel, oxc, and Vite users need no additional setup.

`Actor.spawn` returns an `ActorRef`, not the actor instance. The reference exposes decorated asynchronous actions, read-only `@state` snapshots, and every getter declared by the actor class. An action must not declare an explicit `this` parameter; `@action` rejects it at compile time.

Reading a getter through an `ActorRef` evaluates the class getter with the reference as `this`, so reads of `@state` fields and other getters use the reference's current snapshot. That `this` value contains only `@state` fields, getters, actions, `type`, and `id`; it does not contain `this.input`, private helpers, or fields without `@state`.

### Change state by assignment

State changes by assignment only. `@state` deep-freezes every value assigned to it, including its initial value, so changing a state value in place throws `TypeError`; assign a new value instead.

```ts
@action async add(item: string): Promise<void> {
  this.items.push(item); // TypeError
  this.items = [...this.items, item]; // ok
}
```

A Map or Set in state gets `set`, `add`, `delete` and `clear` that throw. ArrayBuffer views, such as a `Uint8Array`, cannot be frozen; replace them instead of writing into them. Runtimes rely on this rule: a field changed exactly when its value is no longer the same object.

### Keep durable state internal

A private `@state` accessor is persisted and rolled back with public state, but it does not appear on `ActorRef`. Only code inside the actor class can read or write it.

```ts
@actor("todo-list")
class TodoList extends Actor<TodoList, {}> {
  @state accessor #items: string[] = [];

  @action async add(item: string): Promise<void> {
    this.#items = [...this.#items, item];
  }
}
```

Getters read through an `ActorRef` run with the reference as `this`, so they cannot read private state; return derived values from an `@action` or keep them in public `@state`.

Calling an actor API outside `runtime.run(...)` throws `NoActiveActorRuntimeError`. A nested `run` on the same runtime joins the open transaction; a nested `run` on another runtime opens an isolated transaction owned by that runtime.

## Observe actor reads and commits

`Actor.observeReads(work, onRead)` reports each actor reference read performed directly by `work`. State reads report the cached snapshot version. Action calls report the version in that call's reply, and `Actor.refreshValues(ref)` reports the version returned by that refresh. Reads performed inside a called actor or a detached delivery are outside the observation scope.

```ts
const result = await Actor.observeReads(
  () => counter.add(1),
  ({ actor, version }) => recordDependency(actor, version),
);
```

An action call's read also carries `changes: { since, fields }`: the callee's version when the call started to run, and every `@state` field the call's commits changed on the way to the reply's version. A reader that holds the actor at `since` can tell which of its fields moved, even on a runtime whose commits happen in the called actor's own host, where `onCommit` never sees them. Commits before `since`, such as those of actions that ran ahead of the call in the actor's mailbox, are not in it. A call answered from an idempotency key or a journal without running reports no `changes`.

`ActorRuntime.onCommit(listener)` subscribes to commits made by actors hosted in that runtime's isolate and returns an unsubscribe function. The listener receives an `ActorCommitInfo` for each persisted action segment, final action commit, and compensating rollback commit:

```ts
interface ActorCommitInfo {
  readonly actor: ActorDescriptor;
  readonly version: number;
  readonly changed: string[];
}

type ActorCommitListener = (info: ActorCommitInfo) => void | Promise<void>;

const unsubscribe = runtime.onCommit((info) => invalidateReads(info));
```

Each feed event lists the fields changed by that persisted version. Listener invocation is synchronous, best-effort, and at most once, but a returned promise is not awaited. Listener throws and promise rejections do not fail the action. In the Durable Object runtime, configure `createActorHost({ onCommit })` to receive the feed inside each actor's host isolate; `contextProvider` remains an independent optional setting. Delivering those events to another isolate requires an application-owned transport.

## Add application context to actor calls

Augment `ActorContext` with application-owned values, then configure the runtime with an `ActorContextProvider`. `carry()` captures the serializable caller value for each top-level action call. `build()` reconstructs `this.ctx` lazily for the receiving action.

```ts
import type { ActorContextProvider } from "@mekakucity/actors";

declare module "@mekakucity/actors" {
  interface ActorContext {
    requestId: string;
    log(message: string): void;
  }
}

const contextProvider: ActorContextProvider<{ requestId: string }> = {
  carry: () => ({ requestId: requestContext.getStore()!.requestId }),
  build: (carried, hooks, self, origin) => ({
    requestId: carried!.requestId,
    log: (message) => logger.info({ actor: self, origin, message }),
  }),
};

// Pass the provider to a runtime that accepts one, such as createActorHost({ contextProvider })
// from @mekakucity/durable-object. @mekakucity/days has no context provider.
```

An actor reads the current invocation through `this.ctx`. The value is cached only for that invocation and is never stored in actor state or snapshots. Nested actor calls preserve the outer carried value without calling `carry()` again. Detached actions receive `undefined` as their carried value.

The fourth `build()` argument is the detached-chain origin. It is `undefined` for a call chain started outside an actor. A detached invocation receives its own descriptor, and nested actor calls retain that descriptor for the rest of the chain.

`build()` can register transaction work through `hooks.onRollback(fn)` and `hooks.afterCommit(fn)`. `hooks.afterCommit.bestEffort(fn)` is an explicit alias that names the hook's at-most-once delivery guarantee. An action commits its state in segments: the runtime commits the segment so far before each awaited call to another actor and before `Actor.spawn`, `Actor.ofNamed(...)` and `Actor.refreshValues`, and makes the final commit when the action returns. Each after-commit hook runs once, after the first segment commit or final commit that follows its registration, so a notification registered before such a call reaches its subscribers before the call starts. Commit hooks run in registration order and receive the actor's version after that commit and the union of state fields changed by every segment the action has persisted so far. Rollback hooks run in reverse registration order after state rollback. When an action fails after a segment commit, the runtime writes a compensating commit that restores the state from before the action and runs the rollback hooks; the after-commit hooks that already ran are not undone. The runtime awaits every applicable hook. If one or more after-commit hooks fail, including hooks that ran at a segment commit, the action call rejects with `ActorTransactionHookError` after its final commit, and the committed action stays committed. If the action fails instead, it rejects with its own error, and a rollback hook failure retains that error as its cause.

Reading `this.ctx` outside an active action or without a configured provider throws `ActorContextUnavailableError`.

## Send a detached message to the same actor

Use `this.asRef` inside an action to queue another action on the same actor.

```ts
@actor("counter")
class Counter extends Actor<Counter, { initial: number }> {
  @state accessor value = this.input.initial;

  @action async addLater(amount: number): Promise<void> {
    this.asRef.add.runDetached(amount);
  }

  @action async add(amount: number): Promise<void> {
    this.value += amount;
  }
}
```

The self-reference exposes only `runDetached(...)`. The runtime delivers the message after the sending action commits and discards it if that action rolls back. Awaited self-calls are not available because waiting for the current actor to call itself would cause reentrancy.

## Set a timer

A timer runs one of the actor's own actions later. It is a value: make it with `this.asRef.<action>.schedule(...)` and store it in an `@state` field typed `Timer<this>` (any action) or `Timer<this, "name">` (only that action).

```ts
import { Actor, action, actor, state, type Timer } from "@mekakucity/actors";

@actor("playlist")
class Playlist extends Actor<Playlist, {}> {
  @state accessor endsAt = 0;
  @state accessor advanceAt: Timer<this, "advance"> | null = null;

  @action async play(durationMs: number): Promise<void> {
    this.endsAt = Date.now() + durationMs;
    this.advanceAt = this.asRef.advance.schedule({ at: new Date(this.endsAt) });
  }

  @action async skip(): Promise<void> {
    this.advanceAt = null;
  }

  @action async advance(): Promise<void> {
    // runs once advanceAt is due
  }
}
```

- `schedule` takes exactly one of `{ after: { ms } }` or `{ at: Date }`, then the action's arguments. `after` counts from when the timer is made.
- The field is the timer's name. Assigning another timer replaces it, and assigning `null` cancels it. Like any state, a timer is stored with the action's commit and dropped if the action rolls back.
- An action that makes a timer and does not store it in a top-level `@state` field fails with `ActorRuntimeError`.
- When a timer is due, the runtime runs its action as its own root. A run that returns clears the field, unless the action stored another timer there, which is how a timer repeats. A run that throws rolls back and leaves the timer in its field, due again after 2, 4, 8, 16, 32 and 64 seconds; after the sixth retry fails, the field is cleared. The action reads the failed attempts so far from the field's `attempt`. To stop retrying, catch the error, or throw an error named `NonRetryableError`, which clears the field at once.
- Timers run at least once: a run interrupted by a crash runs again.

## Run an action once per key

A client that lost a reply cannot tell whether its call ran. `runIdempotently` lets it send the same call again under the same key, and the action runs only once.

```ts
@actor("chat-room")
class ChatRoom extends Actor<ChatRoom, {}> {
  @state accessor messages: string[] = [];

  @action async post(text: string): Promise<number> {
    this.messages = [...this.messages, text];
    return this.messages.length;
  }
}

await runtime.run(async () => {
  const room = await Actor.ofNamed(ChatRoom, "lobby").orSpawn(() => ({}));
  // A retry with the same key answers the first run's result and posts nothing.
  const position = await room.post.runIdempotently({ key: `${userId}:${callId}` }, "hello");
});
```

- The options come first, then the action's arguments. `windowMs` defaults to 10 minutes.
- A key covers one action of one actor. The same key on another action or another actor is another call.
- A run that returns keeps its result with its last commit, so the key and the state change land together. Within `windowMs` of that commit, a call with the key answers that result without running the action. The runtime keeps the result at least that long, like a cache it never evicts early, and a runtime with durable storage keeps it across restarts.
- A run that throws rolls back and keeps nothing, so the next call with the key runs the action.
- Calls with the same key wait in the actor's mailbox, so concurrent ones get one run's result.
- The same key with other arguments rejects with `ActorIdempotencyKeyError`.
- The key covers the actor's state, not external effects: an action that calls an API should pass the key on to that API too.
- An actor cannot call its own action this way. The self-reference does not offer `runIdempotently`, and a call through another reference to the same actor rejects with `ActorReentrancyError`.

## External I/O

Use detached actions as an outbox and model external work as a multi-transaction saga.

```ts
import { Actor, action, actor, state } from "@mekakucity/actors";

type PaymentResult =
  | { status: "approved"; authorizationId: string }
  | { status: "declined"; reason: string };

declare const paymentApi: {
  authorize(input: { idempotencyKey: string; amount: number }): Promise<PaymentResult>;
};

@actor("order")
class Order extends Actor<Order, { orderId: string; amount: number }> {
  @state accessor orderId = this.input.orderId;
  @state accessor amount = this.input.amount;
  @state accessor status: "draft" | "pendingPayment" | "paid" | "declined" = "draft";
  @state accessor authorizationId: string | null = null;

  @action async checkout(): Promise<void> {
    if (this.status !== "draft") throw new Error(`cannot checkout from ${this.status}`);
    this.status = "pendingPayment";
    const gateway = await Actor.ofNamed(PaymentGateway, "default").orSpawn(() => ({}));
    gateway.authorize.runDetached(this.orderId, this.amount);
  }

  @action async applyPaymentResult(result: PaymentResult): Promise<void> {
    if (this.status !== "pendingPayment") return;
    if (result.status === "approved") {
      this.status = "paid";
      this.authorizationId = result.authorizationId;
    } else {
      this.status = "declined";
    }
  }
}

@actor("payment-gateway")
class PaymentGateway extends Actor<PaymentGateway, {}> {
  @action async authorize(orderId: string, amount: number): Promise<void> {
    const result = await paymentApi.authorize({ idempotencyKey: orderId, amount });
    const order = await Actor.ofNamed(Order, orderId).orNull();
    order?.applyPaymentResult.runDetached(result);
  }
}

const orderId = "order-123";
const amount = 2500;

await runtime.run(async () => {
  const order = await Actor.ofNamed(Order, orderId).orSpawn(() => ({ orderId, amount }));
  await order.checkout();
});
```

Orders are named by order ID so the payment gateway can find them in a later transaction. The authorization request leaves the outbox only after the checkout transaction commits. The payment result is applied in its own transaction. Using the order ID as an idempotency key makes redelivery safe for a runtime that supports it. `@mekakucity/days` attempts each detached message once; if its handler fails, it discards the delivery's uncommitted work and does not retry.

Use `orNull()` for optional lookups, `orThrow()` when a missing actor should fail with an optional custom error, and `orSpawn()` to create a missing named actor.

## Implement a runtime

Import `ActorRuntime` from `@mekakucity/actors` or the runtime-author entry point `@mekakucity/actors/runtime`. The contract uses Node's `node:async_hooks` module to scope the active runtime. Implement these abstract members:

- `run(work)` scopes the runtime and creates or joins its transaction context.
- `spawn(Type, input, key?)` creates an actor in the active transaction. A `key` creates a named actor.
- `resolve(Type, key)` returns the named actor or `null`.
- `refreshValues(ref)` refreshes a reference's snapshot values.
- `invokeRefAction(ref, actionName, args)` sends an action through a reference.
- `invokeLocalAction(instance, actionName, args, run)` invokes a decorated action on its owning actor.
- `runDetached(ref, actionName, args, schedule)` registers detached delivery with the transaction.
- `readSnapshotValue(ref, key)` reads cached state.

`invokeRefActionIdempotently(ref, actionName, args, { key, windowMs })` backs `runIdempotently`. Its default rejects the call, so a runtime opts in by overriding it and storing the key's result with the target's last commit. `idempotencyFingerprint(args)` gives the text to compare a repeated key's arguments by.

The `@mekakucity/actors/runtime` entry point also exports storage-independent building blocks for runtime implementations:

| Domain | Exports |
| --- | --- |
| Actor metadata | `metadataFor`, `actionNameOf` |
| References | `actorRefSurfaceFor`, `createActorRef`, `isActorDescriptor`, `hydrateActorRefs`, `collectActorRefIds` |
| State cloning | `cloneOrThrow`, `assertCloneableResultPrototypes` |
| State snapshots | `stateFields`, `cloneState`, `restoreState`, `createSnapshot`, `changedStateFields`, `restoreSnapshotData`, `deepFreeze` |
| Helper types | `ActorMetadata`, `ActorRefSurface`, `ActorRefHydration`, `ActorStateRecord`, `ActorSnapshot`, `StateData` |

These helpers operate only on supplied values, actor metadata, and callbacks. Runtime-owned storage, scheduling, reference registries, and delivery remain the runtime implementation's responsibility.

Runtime authors can validate the core implementation with `@mekakucity/verify`. Effect-specific conformance is separate so the core suite does not load the optional `effect` peer:

```ts
import { actorRuntimeConformance } from "@mekakucity/verify";
import { actorEffectConformance } from "@mekakucity/verify/effect";
import { MyActorRuntime } from "./my-actor-runtime.js";

const runtimeFactory = () => new MyActorRuntime();
actorRuntimeConformance(runtimeFactory);
actorEffectConformance(runtimeFactory);
```

The verification package requires `vitest`; its Effect suite also requires `effect`. Each test receives a fresh runtime from the factory and opens its own runtime scopes with `runtime.run(...)`. A runtime with a snapshot cache can optionally provide `evictSnapshotCache` to the core suite; runtimes without that capability need no hooks.

## Known limitations

- `ActorEffect.call` widens a generic action method's parameter and result types to the generic bound.
- An asynchronous method without `@action` is indistinguishable from an action at the type level, so it appears on `ActorRef` even though the runtime has not registered it as an action.
