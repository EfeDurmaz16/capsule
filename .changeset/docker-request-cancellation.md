---
"@capsule-sdk/core": minor
"@capsule-sdk/docker": minor
---

Accept an AbortSignal for sandbox commands on adapters that opt in. Docker stops the local Docker client on abort and reports an unknown command outcome with the sandbox locator so callers can safely reconcile or destroy an ephemeral sandbox.
