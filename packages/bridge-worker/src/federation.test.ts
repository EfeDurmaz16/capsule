import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAwsWebIdentityProvider, createAzureFederatedIdentityProvider, createGcpWorkloadIdentityProvider } from "./federation.js";

const jwt = "mock.source.jwt";
const assertion = { get: vi.fn(async () => jwt) };
const aws = { assertion, region: "eu-west-1", roleArn: "arn:aws:iam::123456789012:role/team/build", roleSessionName: "worker+01" };
const google = {
  assertion,
  audience: "//iam.googleapis.com/projects/12345678/locations/global/workloadIdentityPools/build/providers/issuer",
  scopes: ["https://www.googleapis.com/auth/devstorage.read_only", "https://www.googleapis.com/auth/logging.write"]
};
const azure = {
  assertion,
  tenantId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  clientId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
  scope: "https://management.azure.com/.default"
};
const token = { access_token: "mock.bearer", token_type: "Bearer", expires_in: 60 };
const googleToken = { ...token, issued_token_type: "urn:ietf:params:oauth:token-type:access_token" };
const sts = `<?xml version="1.0"?>
<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleWithWebIdentityResult>
    <SubjectFromWebIdentityToken>worker</SubjectFromWebIdentityToken>
    <Credentials>
      <SessionToken>session+/=</SessionToken>
      <AccessKeyId>ASIAEXAMPLE123456789</AccessKeyId>
      <SecretAccessKey>secret+/=</SecretAccessKey>
      <Expiration>2026-01-01T00:15:00Z</Expiration>
    </Credentials>
  </AssumeRoleWithWebIdentityResult>
  <ResponseMetadata><RequestId>id</RequestId></ResponseMetadata>
</AssumeRoleWithWebIdentityResponse>`;
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  request.mockReset();
  assertion.get.mockClear();
  vi.stubGlobal("fetch", request);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function posted(endpoint: string) {
  expect(assertion.get).toHaveBeenCalledWith(15_000);
  expect(request).toHaveBeenCalledTimes(1);
  const [url, init] = request.mock.calls[0];
  expect(url).toBe(endpoint);
  expect(init).toMatchObject({
    method: "POST",
    redirect: "error",
    credentials: "omit",
    signal: expect.any(AbortSignal)
  });
  expect(init?.headers).toEqual({ "Content-Type": "application/x-www-form-urlencoded" });
  return Object.fromEntries(new URLSearchParams(String(init?.body)));
}

describe("worker-side OIDC exchanges", () => {
  it("posts a regional, unsigned AWS Query request and honors the returned expiration", async () => {
    request.mockResolvedValueOnce(new Response(sts));
    const provider = createAwsWebIdentityProvider(aws);
    expect(await provider.get()).toEqual({ accessKeyId: "ASIAEXAMPLE123456789", secretAccessKey: "secret+/=", sessionToken: "session+/=" });
    expect(posted("https://sts.eu-west-1.amazonaws.com/")).toEqual({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      RoleArn: aws.roleArn,
      RoleSessionName: aws.roleSessionName,
      DurationSeconds: "900",
      WebIdentityToken: jwt
    });
    vi.setSystemTime(Date.now() + 870_000);
    request.mockResolvedValueOnce(new Response(sts));
    await expect(provider.get()).rejects.toThrow("Credential renewal failed.");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent Google grants and refreshes on the requested validity boundary", async () => {
    request.mockResolvedValueOnce(Response.json(googleToken)).mockResolvedValueOnce(Response.json({ ...googleToken, access_token: "new" }));
    const provider = createGcpWorkloadIdentityProvider(google);
    expect(await Promise.all([provider.get(), provider.get()])).toEqual(["mock.bearer", "mock.bearer"]);
    expect(posted("https://sts.googleapis.com/v1/token")).toEqual({
      audience: google.audience,
      scope: google.scopes.join(" "),
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      requested_token_type: googleToken.issued_token_type,
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      subject_token: jwt
    });
    vi.setSystemTime(Date.now() + 10_000);
    expect(await provider.get(50_000)).toBe("new");
    expect(assertion.get).toHaveBeenCalledTimes(2);
  });

  it("charges transit time against relative token validity", async () => {
    request.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 2_000);
      return Response.json({ ...token, expires_in: 32 });
    });
    await expect(createAzureFederatedIdentityProvider(azure).get()).rejects.toThrow("Credential renewal failed.");
  });

  it("sends Azure a tenant-specific JWT assertion and a single resource scope", async () => {
    request.mockResolvedValueOnce(Response.json(token));
    expect(await createAzureFederatedIdentityProvider(azure).get()).toBe("mock.bearer");
    expect(posted(`https://login.microsoftonline.com/${azure.tenantId}/oauth2/v2.0/token`)).toEqual({
      client_id: azure.clientId,
      grant_type: "client_credentials",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: jwt,
      scope: azure.scope
    });
  });

  it("rejects invalid destination and scope configuration before acquiring an assertion", () => {
    expect(() => createAwsWebIdentityProvider({ ...aws, region: "eu-west-1.example.com/" })).toThrow();
    expect(() => createAwsWebIdentityProvider({ ...aws, durationSeconds: 899 })).toThrow();
    expect(() => createGcpWorkloadIdentityProvider({ ...google, audience: "https://other.test" })).toThrow();
    expect(() => createGcpWorkloadIdentityProvider({ ...google, scopes: [] })).toThrow();
    expect(() => createAzureFederatedIdentityProvider({ ...azure, tenantId: "../common" })).toThrow();
    expect(() => createAzureFederatedIdentityProvider({ ...azure, scope: azure.scope + " other/.default" })).toThrow();
    expect(assertion.get).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("does not forward a non-JWT credential", async () => {
    assertion.get.mockResolvedValueOnce("private");
    await expect(createAzureFederatedIdentityProvider(azure).get()).rejects.toThrow("Credential renewal failed.");
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    sts.replace("<SessionToken>session+/=</SessionToken>", ""),
    sts.replace("</Credentials>", "<SessionToken>duplicate</SessionToken></Credentials>"),
    sts.replace("2026-01-01", "2025-01-01"),
    sts.replace("2026-01-01", "2026-02-31"),
    sts.replace("<Credentials>", "<!DOCTYPE fake><Credentials>"),
    sts.replace("</AssumeRoleWithWebIdentityResponse>", "")
  ])("rejects incomplete or expired STS credentials %#", async (body) => {
    request.mockResolvedValueOnce(new Response(body));
    await expect(createAwsWebIdentityProvider(aws).get()).rejects.toThrow("Credential renewal failed.");
  });

  it.each([
    token,
    { ...googleToken, error: jwt },
    { ...googleToken, issued_token_type: "other" },
    { ...googleToken, expires_in: 30 },
    { ...googleToken, expires_in: "900" },
    { ...googleToken, token_type: "basic" },
    { ...googleToken, access_token: "bad\nheader" }
  ])("rejects invalid bearer grants %#", async (body) => {
    request.mockResolvedValueOnce(Response.json(body));
    await expect(createGcpWorkloadIdentityProvider(google).get()).rejects.toThrow("Credential renewal failed.");
  });

  it("redacts remote failures, refuses redirects and bounds response size", async () => {
    const provider = createAzureFederatedIdentityProvider(azure);
    request
      .mockResolvedValueOnce(Response.redirect("https://example.org", 307))
      .mockResolvedValueOnce(new Response(jwt, { status: 403 }))
      .mockRejectedValueOnce(new Error(jwt))
      .mockResolvedValueOnce(Response.json({ ...token, extra: "x".repeat(65536) }));
    for (let i = 0; i < 4; i++) await expect(provider.get()).rejects.toThrow(/^Credential renewal failed\.$/);
    expect(request).toHaveBeenCalledTimes(4);
  });
});
