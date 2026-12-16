---
"@capsule-sdk/bridge-worker": patch
"@capsule-sdk/core": patch
"@capsule-sdk/docker": minor
"@capsule-sdk/cli": minor
---

Embed a V8 code cache when building the standalone bridge worker and support
`--no-code-cache` for a plain build. Reduce temporary allocations in log
collection and handle split UTF-8 at Docker capture limits. Add opt-in
`artifactBatch: "trusted-node"` collection for small files in trusted Linux
containers. Expose Vercel runtime log limits and deadlines in `capsule edge logs`.
