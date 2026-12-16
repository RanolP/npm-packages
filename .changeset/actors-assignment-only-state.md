---
"@mekakucity/actors": minor
"@mekakucity/verify": minor
---

State changes by assignment only: `@state` deep-freezes every value assigned to it, so changing a state value in place throws `TypeError`. Runtimes can now tell changed fields apart by reference, through the new `readState` runtime helper. `deepFreeze` leaves ArrayBuffer views writable instead of throwing on them. The conformance suite checks that in-place changes throw.
