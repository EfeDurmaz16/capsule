# Nanocode Hands with Capsule

The Rust example implements [Nanocode's HandProvider](https://github.com/nanocodexyz/nanocode/blob/3696f9d069d909a8cd77fb647b86383547f956df/crates/runtime/hands/src/provider.rs#L105-L112).
It starts a private Node child and calls the Capsule fleet adapter over stdin and stdout. The child creates temporary directories on your machine and removes them on stop or orderly shutdown. It accepts no shell commands, paths or credentials.

From the Capsule root, use Node 22 or newer, pnpm 10.32.1, Git and Rust 1.97 or newer.

```sh
pnpm install --frozen-lockfile
pnpm --filter '@capsule-sdk/ai...' run build
git clone https://github.com/nanocodexyz/nanocode.git ../nanocode
sh examples/nanocode-hands/rust/smoke.sh ../nanocode
```

The smoke script builds against one pinned revision in a disposable directory, offline. The Rust side checks the Hand returned by the worker, lists it, stops it and rejects a second stop. No model, account or hosted sandbox is needed.

## Use an existing fleet

```ts
import { createHandProvider } from "@capsule-sdk/ai/fleet";

const hands = createHandProvider({ provider, size: "default", nanoUsdPerHour: 0 });
try {
  const hand = await hands.start("default");
  const sandbox = hands.session(hand.id);
  await runTrustedStep(sandbox);
  await hands.stop(hand.id);
} finally {
  await hands.close();
}
```

Dedicate a fresh local, Vercel or Daytona fleet to this owner. Supply the real machine configuration and hourly rate yourself. The rate describes a Hand and does not enforce a budget. The example is local only.

One adapter owns one size in a single process. List reports settled leases, not a cloud health probe. If creation is ambiguous, call stop with the exact handId on the rejected start error. Never infer ownership from list order. Supply the fleet's reconcile callback to confirm deletion before capacity returns. Retry failed cleanup. Finish work before releasing the lease. Stopping blocks new session lookups but cannot revoke a raw handle already held by a caller.

This bridge implements lifecycle only. Tool execution, file transport, tenant policy and recovery after a host crash require a separate host. Never expose this example as a network service.
