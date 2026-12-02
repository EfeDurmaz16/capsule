---
"@capsule-sdk/core": minor
"@capsule-sdk/cloud-run": minor
"@capsule-sdk/ecs": minor
---

Support durable service creation and recovery with a local deployment state path and an idempotency key. Cloud Run and ECS verify ownership, image and revision when callers repeat a deployment after an interrupted create.
