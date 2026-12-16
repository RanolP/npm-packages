---
"@mekakucity/days": minor
---

Actor isolates start from a V8 snapshot of the evaluated actor modules, which cuts loading an isolate from about 16 ms to about 3 ms. Values made while a module evaluates are shared by every isolate; modules that leave a timer running at load fall back to evaluating in every isolate.
