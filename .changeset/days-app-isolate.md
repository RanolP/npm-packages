---
"@mekakucity/days": minor
---

The days host gets an experimental app mode: `days --apps --listen <app.sock> --admin <admin.sock>` serves many Worker-style bundles from one process, each in its own isolate with web APIs, Node built-in subsets and `cloudflare:workers` `env`. The admin socket deploys, redeploys and removes apps over HTTP, and the app socket serves them over HTTP/1.1 or h2c.
