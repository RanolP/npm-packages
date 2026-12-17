---
"@mekakucity/days": minor
---

A `days --apps` deploy takes `"outbound": [{"origin", "headers"}]`: days adds those headers to the app's requests to exactly that origin, where the app cannot read or override them, and drops them on a redirect to another origin. `PUT /apps/<name>/outbound` renews them in the running app without reloading it.
