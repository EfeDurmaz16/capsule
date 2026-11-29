// The stock CLI uses Cloud Run's production API origin. Route only that API and
// the test's loopback token service to the fixture, preserving the real HTTP requests.
function loopbackOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.href !== url.origin + "/") {
    throw new Error("Cloud Run CLI fixture requires a loopback origin.");
  }
  return url.origin;
}

const fixture = loopbackOrigin(process.env.CAPSULE_TEST_CLOUD_RUN_ORIGIN);
const tokens = loopbackOrigin(process.env.CAPSULE_TEST_CLOUD_RUN_TOKEN_ORIGIN);

const fetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === tokens && url.pathname === "/token") return fetch(input, { ...init, redirect: "error" });
  if (url.origin !== "https://run.googleapis.com" || !url.pathname.startsWith("/v2/")) {
    throw new Error("Unexpected Cloud Run CLI fixture request.");
  }
  return fetch(new URL(url.pathname + url.search, fixture), { ...init, redirect: "error" });
};
