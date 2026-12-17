---
"@mekakucity/days": minor
---

Breaking: `days --apps --listen` takes a TCP address such as `0.0.0.0:8080` instead of a Unix socket path, so a reverse proxy on another host or container reaches the apps. `--admin` stays a Unix socket that only its owner can open.
