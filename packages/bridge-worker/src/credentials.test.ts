import { describe, expect, it, vi } from "vitest";
import { createRenewableCredentialProvider, createVercelOidcProvider } from "./credentials.js";

describe("renewable credentials", () => {
  it("coalesces cold reads and renewals, preserving the configured floor and each caller's minimum", async () => {
    let now = 0;
    let sequence = 0;
    const provider = createRenewableCredentialProvider({
      now: () => now,
      minValidityMs: 10,
      load: async () => ({ value: ++sequence, expiresAtMs: now + 100 })
    });
    const burst = () => Promise.all(Array.from({ length: 100 }, () => provider.get(0)));
    expect(await burst()).toEqual(Array(100).fill(1));
    now = 89;
    expect(await provider.get()).toBe(1);
    now = 90;
    expect(await burst()).toEqual(Array(100).fill(2));
    now = 91;
    const requests = [provider.get(99), provider.get(100), provider.get()];
    expect(await Promise.allSettled(requests)).toMatchObject([
      { status: "fulfilled", value: 3 },
      { status: "rejected", reason: new Error("Insufficient credential lifetime.") },
      { status: "fulfilled", value: 3 }
    ]);
    expect(sequence).toBe(3);
  });

  it("discards the previous value on failure, shares a sanitized error and allows another attempt", async () => {
    let attempts = 0;
    const provider = createRenewableCredentialProvider({
      now: () => 0,
      load() {
        if (++attempts === 2) throw new Error("confidential");
        return Promise.resolve({ value: attempts, expiresAtMs: 10 });
      }
    });
    expect(await provider.get()).toBe(1);
    const errors = await Promise.allSettled([provider.get(11), provider.get()]);
    for (const result of errors) expect(result).toMatchObject({ status: "rejected", reason: new Error("Credential renewal failed.") });
    expect(await provider.get()).toBe(3);
  });

  it.each([-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])("rejects invalid milliseconds %s", async (invalid) => {
    const load = vi.fn(async () => ({ value: "test", expiresAtMs: invalid }));
    expect(() => createRenewableCredentialProvider({ load, minValidityMs: invalid })).toThrow("Invalid credential timing");
    const provider = createRenewableCredentialProvider({ load });
    await expect(provider.get(invalid)).rejects.toThrow("Invalid credential timing");
    expect(load).not.toHaveBeenCalled();
    await expect(provider.get()).rejects.toThrow("Credential renewal failed");
  });
});

const teamId = "team_test";
const subjectToken = async () => "test.subject.jwt";

describe("Vercel workload identity", () => {
  it("pins the public CLI client, team, policy and endpoint, and re-reads the issuer on renewal", async () => {
    let now = 0;
    let reads = 0;
    const requests: Request[] = [];
    const provider = createVercelOidcProvider({
      teamId,
      policyId: "policy_one",
      subjectToken: async () => "test.subject." + ++reads,
      now: () => now,
      fetch: async (url, init) => {
        requests.push(new Request(url, init));
        return Response.json({ access_token: "access-" + requests.length, token_type: "Bearer" });
      }
    });
    expect(await provider.get()).toBe("access-1");
    now = 569_999;
    expect(await provider.get()).toBe("access-1");
    now++;
    expect(await Promise.all([provider.get(), provider.get()])).toEqual(["access-2", "access-2"]);
    expect(requests).toHaveLength(2);
    for (const [i, request] of requests.entries()) {
      expect(request.url).toBe("https://api.vercel.com/login/oauth/token");
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("error");
      expect(request.credentials).toBe("omit");
      expect(request.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
      expect(Object.fromEntries(new URLSearchParams(await request.text()))).toEqual({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        client_id: "cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp",
        subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        team_id_or_slug: teamId,
        policy_id: "policy_one",
        subject_token: "test.subject." + (i + 1)
      });
    }
    expect(JSON.stringify(provider)).toBe("{}");
  });

  it("charges transport latency, honors short grants and caps oversized lifetimes", async () => {
    let now = 0;
    let count = 0;
    const provider = createVercelOidcProvider({
      teamId,
      subjectToken,
      now: () => now,
      fetch: async () => {
        now += 1000;
        return Response.json({ access_token: "test" + ++count, expires_in: count === 1 ? 31 : 3600 });
      }
    });
    await expect(provider.get()).rejects.toThrow("Credential renewal failed");
    expect(await provider.get()).toBe("test2");
    now += 569_000;
    expect(await provider.get()).toBe("test3");
  });

  it("refuses ambiguous scope and malformed subjects before sending anything", async () => {
    const fetch = vi.fn(async () => new Response());
    expect(() => createVercelOidcProvider({ teamId: "slug", subjectToken, fetch })).toThrow("team ID");
    expect(() => createVercelOidcProvider({ teamId, policyId: "", subjectToken, fetch })).toThrow("policy ID");
    const provider = createVercelOidcProvider({ teamId, subjectToken: async () => "test.other.jwt\nsecret", fetch });
    await expect(provider.get()).rejects.toThrow("Credential renewal failed");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    () => new Response("confidential", { status: 403 }),
    () => new Response("confidential"),
    () => Response.json({ error: "confidential", access_token: "test" }),
    () => Response.json({ access_token: "a".repeat(65_536) }),
    () => Response.json({ access_token: "test", issued_token_type: "urn:ietf:params:oauth:token-type:id_token" }),
    () => Response.json({ access_token: "test\nconfidential" }),
    () => Response.json({ access_token: "test", token_type: "unknown" }),
    () => Response.json({ access_token: "test", expires_in: "600" }),
    () => Response.json({ access_token: "test", expires_in: 0 }),
    () => {
      throw new Error("confidential");
    }
  ])("never caches or discloses a failed exchange %#", async (badResponse) => {
    let attempt = 0;
    const provider = createVercelOidcProvider({
      teamId,
      subjectToken,
      fetch: async () => (++attempt === 1 ? badResponse() : Response.json({ access_token: "recovered" }))
    });
    await expect(provider.get()).rejects.toEqual(new Error("Credential renewal failed."));
    expect(await provider.get()).toBe("recovered");
  });
});
