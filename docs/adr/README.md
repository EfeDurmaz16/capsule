# Architecture Decision Records

Capsule uses ADRs for decisions that shape the public SDK contract, adapter model, provider boundary, or maintenance strategy.

These records are intentionally short and explicit. They capture what Capsule chooses, what it rejects for now, and what the project gains or loses from that choice.

## Records

- [0001: Use plain strict TypeScript for the v1 core](0001-plain-typescript-core.md)
- [0002: Keep the SDK core serverless and database-free](0002-serverless-database-free-core.md)
- [0003: Prefer adapter-first provider boundaries](0003-adapter-first-provider-boundaries.md)
- [0004: Treat receipts as observational evidence](0004-observational-receipts.md)
- [0005: Make evidence-grade receipts an explicit profile](0005-evidence-grade-receipts.md)
- [0006: Group cloud adapters by provider and service (proposed)](0006-provider-service-namespaces.md)
