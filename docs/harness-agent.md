# Run Codex with HarnessAgent v2

`createHarnessSandboxPool` shares one sandbox lookup per ID and caps the number of sessions a process can hold. Pass its resolver directly to [HarnessAgent](https://ai-sdk.dev/docs/ai-sdk-harnesses/harness-agent). Your application supplies the provider SDK.

Build from the repository root with `pnpm --filter '@capsule-sdk/ai...' build`. In a workspace app that depends on `@capsule-sdk/ai`, install `@ai-sdk/harness@2.0.2`, `@ai-sdk/harness-codex@2.0.2`, `@ai-sdk/sandbox-vercel@1.0.214` and `zod@4`.

This example creates a **billable** Vercel Sandbox and runs Codex inside it. Set `VERCEL_OIDC_TOKEN` for the sandbox, `OPENAI_API_KEY` for direct model access and `CODEX_MODEL` to a model your API account supports. The [Codex adapter](https://ai-sdk.dev/providers/ai-sdk-harnesses/codex) uses request transformations to keep the API key on the host. A ChatGPT CLI login alone cannot authorize this adapter.

```ts
import { randomUUID } from "node:crypto";
import { HarnessAgent } from "@ai-sdk/harness/agent";
import { codex } from "@ai-sdk/harness-codex";
import { createVercelNetworkSandboxSession } from "@ai-sdk/sandbox-vercel";
import { createHarnessSandboxPool } from "@capsule-sdk/ai";

const model = process.env.CODEX_MODEL;
if (!model || !process.env.OPENAI_API_KEY || !process.env.VERCEL_OIDC_TOKEN) throw new Error("Missing model or credentials");

const pool = createHarnessSandboxPool({
  maxSessions: 2,
  create: ({ sandboxId, abortSignal }) => createVercelNetworkSandboxSession({ sandboxId, abortSignal, timeout: 300_000 })
});

try {
  const agent = new HarnessAgent({ harness: codex, model, auth: "direct", getSandboxSession: pool.getSandboxSession });
  const session = await agent.createSession({ sandboxId: `demo-${randomUUID()}` });
  const result = await agent.generate({ session, prompt: "Run node --version and report its output." });
  console.log(result.text);
} finally {
  await pool.close();
}
```

## Ownership and cleanup

- Use one pool per trusted namespace. Authorize IDs before lookup. Both newly created and resumed sandboxes must be safe for this caller to destroy.
- Pending lookups and failed cleanups count toward `maxSessions`. At capacity a new ID fails immediately. An individual caller can abort its wait without cancelling a shared lookup.
- An optional `resume` callback may return `undefined` only for a confirmed missing sandbox. Propagate network and authorization errors. Reconcile ambiguous creation failures with the provider by ID before retrying.
- Wait for all turns to finish before calling `pool.release(sandboxId)` or `pool.close()`. Closing stops admission and destroys all owned sessions. Retry cleanup if destruction fails.
- This example uses in-memory agent state. For durable turns, configure a stable agent ID and a shared World. The pool itself stays process-local. Coordinate ownership across processes and keep the sandbox available until the last turn completes.
