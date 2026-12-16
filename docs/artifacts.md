# Artifacts

An `Artifact` is a named file produced by a run: a build output, a report, a log dump. Capsule treats
artifacts as content-addressed evidence. Each carries a `sha256` over its bytes so a receipt or manifest
can prove what was produced without storing the bytes themselves.

```ts
interface Artifact {
  name: string;
  path?: string;
  contentType?: string;
  sizeBytes?: number;
  sha256?: string;
  url?: string;
}
```

## Hash verification

`verifyArtifactHash(artifact, content)` recomputes `sha256(content)` and compares it against the hash the
artifact claims. A missing claimed hash returns `{ valid: false, reason: "missing-hash" }` rather than
passing, so "no hash" is never mistaken for "trusted".

```ts
import { verifyArtifactHash } from "@capsule-sdk/core";

const result = verifyArtifactHash(artifact, bytes);
// { valid: true } | { valid: false, reason: "hash-mismatch", expected, actual } | { valid: false, reason: "missing-hash", actual }
```

## Artifact manifest

`createArtifactManifest(artifacts)` produces a versioned, verifiable manifest, mirroring the evidence
bundle. The digest is a `sha256` over the canonical (key-sorted, `undefined`-dropped) payload, so it is
stable regardless of object key order and changes if any entry is added, removed, or tampered with.

```ts
import { createArtifactManifest, verifyArtifactManifest } from "@capsule-sdk/core";

const manifest = createArtifactManifest(artifacts);
// { schema: "capsule.artifact.manifest.v1", createdAt, entries: [...], digest: { algorithm: "sha256", value } }

verifyArtifactManifest(manifest); // { valid: true } | { valid: false, reason: "digest-mismatch", expectedDigest, actualDigest }
```

`createdAt` is part of the digest, so a manifest is bound to when it was built. Pass a fixed `createdAt`
to make digests reproducible in tests.

## Filesystem collector

`collectFileArtifacts(dir, options?)` walks a directory with `node:fs`, hashes each regular file, and
returns `Artifact[]` with posix-style relative paths.

```ts
import { collectFileArtifacts } from "@capsule-sdk/core";

const { artifacts, truncated, truncation } = collectFileArtifacts("./out", { maxFiles: 1000, maxBytes: 64 * 1024 * 1024 });
```

Honest bounds:

- Symlinks (file or directory) are never followed, so collection cannot escape the tree or loop.
- Entries are visited in sorted order for deterministic output.
- `maxFiles` (default 1000) and `maxBytes` (default 64 MiB) bound the walk. On hitting a bound the result
  is `truncated: true` with `truncation` naming the reason and what was collected so far. A single file
  larger than the remaining byte budget is skipped whole, never partially hashed.

## Docker artifact collection

The Docker adapter declares `sandbox.artifacts` as `emulated`: collection happens at the Capsule adapter
boundary, not in a provider-native artifact store. `job.artifacts` is declared `unsupported` (see below).

- `sandbox.exec` collects artifacts. Pass `ExecSpec.artifactPaths` (container paths). After the command
  runs, the adapter copies each path out of the live container into a throwaway temp dir,
  runs `collectFileArtifacts` over it, and returns the results on `ExecResult.artifacts` (and the receipt's
  `artifactHashes`). A failing `docker cp` surfaces as a provider error.

  ```ts
  const exec = await sandbox.exec({ command: ["sh", "-lc", "make build"], artifactPaths: ["/workspace/dist"] });
  exec.artifacts; // hashed files copied out of /workspace/dist
  ```

- Copies keep their location relative to the deepest directory shared by all requested paths. A single
  path, or paths in one directory, keep the plain basename layout; `/a/out.txt` and `/b/out.txt` land at
  `a/out.txt` and `b/out.txt` instead of overwriting each other. A path requested twice, or the container
  root itself, is rejected before any `docker cp`.

- By default each path is one `docker cp` call. Paths where none lies inside another are copied up to four at a time;
  when one requested path is inside another, or two paths could name one host path on a case- or
  Unicode-insensitive file system (`/c/out` and `/c/OUT/x`), the copies run one after another in request
  order. Before each of those copies every directory on the way to its destination is checked: if an earlier
  copy put a symbolic link or a file there (the container can plant `/out/logs -> /host/dir`), the exec
  rejects instead of letting `mkdir -p` or `docker cp` follow it and write on the host. After a
  failed copy no further copy starts, the running ones finish, and the error of the earliest failed path is
  raised. Copying through one tar stream was measured and not used: it needs `tar` in the container, runs
  as the container user and extracts a container-controlled archive on the host, so it cannot match
  `docker cp` exactly.

- `job.run` returns no artifacts. Docker jobs run with `docker run --rm`, so the container is removed the
  moment the process exits, before any `docker cp` could reach it. Collecting job artifacts would require
  restructuring job execution into a create/start/wait/cp/rm lifecycle; until that exists, job artifacts
  stay `[]` and the capability is declared `unsupported`. Use a sandbox with `artifactPaths` when you need
  artifacts from Docker.

### Optional batching for trusted Node images

Use `docker({ artifactBatch: "trusted-node" })` only when the operator trusts the image and its Node
runtime, including after the user command. The helper runs as the container user and can return false
content if that runtime is compromised. It requires Linux on x64 or arm64, `/usr/local/bin/node`, and
`/proc/self/fd`. It is disabled on Windows hosts.

For 2 to 1000 disjoint regular files, one extra `docker exec` can replace all the copies. The helper
opens the exact requested paths component by component without following symbolic links. It sends
indexed base64 bytes. The host validates the entire response, chooses the destinations from the request
and runs the usual filesystem collector. Only hashes and metadata appear in artifacts and receipts.

The fast path accepts canonical absolute paths using ASCII letters, digits, dots, hyphens, underscores
and slashes outside `/dev`, `/proc` and `/sys`. It caps arguments at 64 KiB and total file bytes at
1 MiB, reduced further for lower output limits. The helper timeout is at most five seconds.
Ineligible paths, directories, oversize batches and unavailable helpers use the original copy path.
An observed symlink or special file, a timeout, or malformed or truncated data fails collection.
The default collector limits still apply to the original copy path.

Run `CAPSULE_ARTIFACT_BATCH_SMOKE=1 pnpm exec vitest run packages/docker/src/artifact-batch.test.ts --reporter=verbose`
to compare both modes on the same isolated sandbox. It requires a cached `node:22-alpine` image,
disables networking and image pulls, and compares all file metadata and hashes over five alternating runs.

## Other sandbox providers

E2B, Daytona and Modal declare `sandbox.artifacts` as `unsupported`. They do not copy `artifactPaths`, so
their `ExecResult.artifacts` stays `[]`; check `capsule.supports("sandbox.artifacts")` before relying on
artifacts.
