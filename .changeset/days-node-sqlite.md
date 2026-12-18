---
"@mekakucity/days": minor
---

`node:sqlite` works in days app isolates deployed without a heap limit, such as the ones `daysPool` runs test files in. It opens in-memory databases with Node's statements, parameters, results and `serialize`/`deserialize`, so a test can keep its database in SQLite as it does under Node. An app held to a heap limit gets no databases, since SQLite's memory is outside the V8 heap the limit counts.
