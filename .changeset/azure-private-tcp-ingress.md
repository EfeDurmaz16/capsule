---
"@capsule-sdk/azure": patch
---

Preserve explicitly private secondary TCP ports when deploying an Azure Container App. Capsule sends internal ARM port mappings and rejects unsupported private mappings before calling ARM. The primary port and secondary ports without `public: false` keep their existing behavior.
