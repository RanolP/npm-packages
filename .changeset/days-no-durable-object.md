---
"@mekakucity/days": minor
---

Breaking: `cloudflare:workers` in a `days --apps` app no longer exports `DurableObject` or `WorkflowEntrypoint`. They were empty classes, so a bundle that used Durable Objects or Workflows deployed and then failed when it called them. Such a bundle now fails to deploy; keep state in actors instead.
