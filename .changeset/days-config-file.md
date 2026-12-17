---
"@mekakucity/days": minor
---

Breaking: `days --apps` takes one config file, `days --apps <config.json>`, instead of flags. It holds `listen`, `admin`, and optionally `deployments`, `drainTimeoutMs` (milliseconds, where `--drain-timeout` took seconds) and `telemetry`. An unknown key fails at start.
