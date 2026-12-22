---
"@mekakucity/actors": minor
"@mekakucity/days": minor
"@mekakucity/durable-object": minor
"@mekakucity/verify": minor
---

The read an action call reports carries `changes: { since, fields }`: the callee's version when the call started to run, and every `@state` field the call's commits changed on the way to the reply's version. A reader that holds the actor at `since`, such as a page that read one field before a mutation, can tell whether that field moved without seeing the commits, which on `@mekakucity/days` and `@mekakucity/durable-object` run in the called actor's own host. A call answered from an idempotency key or a journal without running reports no `changes`. `@mekakucity/verify` checks it, and the three packages now need `@mekakucity/actors` 0.11.
