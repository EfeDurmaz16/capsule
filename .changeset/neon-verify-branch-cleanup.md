---
"@capsule-sdk/neon": patch
"@capsule-sdk/preview": patch
---

Keep preview cleanup pending while Neon is still deleting a branch, and avoid routing ambiguous creation responses to destructive cleanup actions.
