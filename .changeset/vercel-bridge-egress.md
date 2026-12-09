---
"@capsule-sdk/bridge-worker": minor
---

The Vercel v1 bridge profile now denies sandbox egress by default and checks the active session firewall before every command. Configure `policy.network` with exact allowed hosts or explicitly choose `{"mode":"all"}` to restore the previous unrestricted behavior. Recreate sandboxes whose session policy differs from the worker configuration.
