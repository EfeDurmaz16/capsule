---
"@capsule-sdk/ai": minor
---

Add `createHarnessSandboxPool` for HarnessAgent sandbox resolution. The pool coalesces concurrent requests for a sandbox, limits open sessions per process and provides explicit cleanup without new runtime dependencies.
