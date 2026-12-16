---
"@mekakucity/days": minor
---

The days host gets an experimental app mode: `days --apps` serves many Worker-style bundles from one process, each in its own isolate with web APIs, Node built-in subsets and `cloudflare:workers` `env`. A controller deploys, redeploys, removes and sends requests to apps over JSON lines on stdin and stdout.
