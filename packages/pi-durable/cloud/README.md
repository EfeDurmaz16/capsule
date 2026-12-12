# E2B live checks

These commands create a billable sandbox. Run only in an authorized isolated project. The standard tests use a mocked E2B boundary.

Use a trusted Linux x64 E2B template with current envd (at least 0.5.2), Bash, Python 3.9+ with executable memfd support, and a non-root account named `user`. In the template's root build step, run `install -d -o user -g user -m 0700 /workspace`. Keep that directory empty. Limit the template to two CPUs and 2048 MiB. Record its ID, freeze the build and use a fresh ID for each revision. SDK 2.20.0 can verify the template ID, but the ID does not prove an immutable image digest.

From the built package directory, inject `E2B_API_KEY` through your secret manager. Set `E2B_TEMPLATE_ID` to the ID, with no tag or alias. Unset debug and endpoint overrides.

```sh
PI_E2B_LIVE=1 node cloud/smoke.mjs
PI_DOCKER_IMAGE="$LOCAL_DIGEST_REFERENCE" PI_E2B_LIVE=1 node cloud/smoke.mjs
```

The first command writes a binary fixture and a shell counter, closes the client and checks both after reattachment. The second starts on Docker and migrates those files to E2B. Both clean up before printing a successful timing sample. Exit code 2 means a missing opt-in or credential.

| Capability | E2B behavior                                                                                                                                                           |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity   | Private intent file, provider metadata, template and sandbox ID checked before reconnect. An ambiguous create only reconciles one owned sandbox.                       |
| Access     | Secure controller, public traffic and outbound Internet disabled. No shared volumes.                                                                                   |
| Runtime    | Five-minute provider timeout per create or connect. Closing requests a two-minute idle timeout. Destroy kills the sandbox.                                             |
| Pi         | Verified packaged daemon, binary stdin and base64 stdout over the E2B commands API. The SDK retains output, so the relay caps encoded stdout at 64 MiB per connection. |
| Failure    | A missing heartbeat ends the relay after about 15 seconds. Reopen after checking any interrupted command. No automatic command replay.                                 |
| Migration  | Docker to E2B only. Remote background processes cannot be reliably fenced for export.                                                                                  |

If provisioning or cleanup is uncertain, retain the private state directory, reconcile the matching sandbox in E2B and check expiry before starting another workspace. Never copy the API key into the sandbox.

To test the real x64 daemon and Python relay offline after pulling the pinned Python image, run `PI_E2B_LOOPBACK=1 pnpm exec vitest run packages/pi-durable/src/cloud.test.ts` at the Capsule root. Docker emulates the E2B command channel in that test.
