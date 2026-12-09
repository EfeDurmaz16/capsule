---
"@capsule-sdk/bridge-worker": patch
---

Limit concurrent Vercel worker creates per account in a shared state file. Honor create throttling across restarts while keeping observation and cleanup available.
