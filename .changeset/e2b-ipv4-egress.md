---
"@capsule-sdk/e2b": minor
---

Add the opt-in `enforceIpv4EgressAllowlist` adapter option. In allowlist mode, E2B receives the literal IPv4 destinations and a deny-all IPv4 rule at sandbox creation. Unsupported destinations and E2B debug mode fail before the SDK creates a sandbox. Existing best-effort and no-internet policies retain their behavior.
