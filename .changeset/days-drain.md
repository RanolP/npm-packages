---
"@mekakucity/days": minor
---

`days --apps` drains on SIGTERM: it stops accepting connections, answers 503 to new requests, and exits once the requests in flight and the apps' running actor actions finish. `--drain-timeout <seconds>` bounds that wait.
