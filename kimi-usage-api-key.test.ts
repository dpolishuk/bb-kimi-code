import { describe, expect, it } from "vitest";

import { readKimiUsage } from "./src/kimi-usage.js";

const USAGE_URL = "https://kimi.example.test/coding/v1/usages";
const KEY = "sk-kimi-secret-key-0001";
const NOW_MS = Date.UTC(2026, 11, 12, 12, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);

// Shape of the real GET https://api.kimi.com/coding/v1/usages answer.
const usageBody = () => ({
  usages: {
    limit_5h: { used_ratio: 0.25, reset_time: "2026-12-12T15:00:00Z" },
    limit_7d: { used_ratio: 0.5, reset_time: "2026-12-15T00:00:00Z" },
  },
});

interface Call {
  url: string;
  authorization: string | null;
}

function harness(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = {
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const runtimeAuth = (apiKey: string | undefined) => ({
  credentialPath: "/nonexistent/kimi-code.json",
  usageUrl: USAGE_URL,
  ...(apiKey === undefined ? {} : { apiKey }),
});

const oauthJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    access_token: "oauth-access",
    refresh_token: "oauth-refresh",
    expires_at: NOW_S + 800,
    expires_in: 900,
    ...overrides,
  });

describe("Kimi usage with an API key", () => {
  it("uses the apiKey as Bearer and parses the limits when there are no OAuth credentials", async () => {
    const h = harness(() => new Response(JSON.stringify(usageBody()), { status: 200 }));

    const result = await readKimiUsage({
      fetchImpl: h.fetchImpl,
      now: () => NOW_MS,
      runtimeAuth: runtimeAuth(KEY),
    });

    expect(result).toEqual({
      supported: true,
      usage: {
        accountEmail: null,
        planLabel: null,
        status: "ok",
        windows: [
          { label: "5h limit", resetsAt: "2026-12-12T15:00:00Z", usedPercent: 25 },
          { label: "Weekly limit", resetsAt: "2026-12-15T00:00:00Z", usedPercent: 50 },
        ],
      },
    });
    expect(h.calls).toEqual([{ url: USAGE_URL, authorization: "Bearer " + KEY }]);
  });

  it("falls back to the apiKey when the credentials file has no access_token", async () => {
    const h = harness(() => new Response(JSON.stringify(usageBody()), { status: 200 }));

    const result = await readKimiUsage({
      fetchImpl: h.fetchImpl,
      now: () => NOW_MS,
      credentials: JSON.stringify({ refresh_token: "r" }),
      runtimeAuth: runtimeAuth(KEY),
    });

    expect(result).toMatchObject({ usage: { status: "ok" } });
    expect(h.calls.map((c) => c.authorization)).toEqual(["Bearer " + KEY]);
  });

  it("prefers OAuth credentials over the apiKey", async () => {
    const h = harness(() => new Response(JSON.stringify(usageBody()), { status: 200 }));

    const result = await readKimiUsage({
      fetchImpl: h.fetchImpl,
      now: () => NOW_MS,
      credentials: oauthJson(),
      runtimeAuth: runtimeAuth(KEY),
    });

    expect(result).toMatchObject({ usage: { status: "ok" } });
    expect(h.calls.map((c) => c.authorization)).toEqual(["Bearer oauth-access"]);
  });

  it.each([401, 403])(
    "reports a rejected apiKey (HTTP %i) without refreshing OAuth or leaking the key",
    async (status) => {
      const h = harness(() => new Response("", { status }));

      const result = await readKimiUsage({
        fetchImpl: h.fetchImpl,
        now: () => NOW_MS,
        runtimeAuth: runtimeAuth(KEY),
      });

      expect(h.calls).toHaveLength(1);
      expect(h.calls.every((c) => c.url === USAGE_URL)).toBe(true);
      expect(result).toMatchObject({ supported: true, usage: { status: "error" } });
      expect(JSON.stringify(result)).not.toContain(KEY);
    },
  );

  it("does not leak the apiKey through a network error message", async () => {
    const fetchImpl = (async () => {
      throw new Error("connect failed for Bearer " + KEY);
    }) as typeof fetch;

    const result = await readKimiUsage({
      fetchImpl,
      now: () => NOW_MS,
      runtimeAuth: runtimeAuth(KEY),
    });

    expect(result).toMatchObject({ usage: { status: "error" } });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("reports unauthenticated with neither OAuth credentials nor an apiKey", async () => {
    const h = harness(() => new Response("", { status: 200 }));

    const result = await readKimiUsage({
      fetchImpl: h.fetchImpl,
      now: () => NOW_MS,
      runtimeAuth: runtimeAuth(undefined),
    });

    expect(result).toEqual({ supported: true, usage: { status: "unauthenticated" } });
    expect(h.calls).toHaveLength(0);
  });
});

describe("Kimi usage with a malformed or null response body", () => {
  const invalid = {
    supported: true,
    usage: {
      accountEmail: null,
      planLabel: null,
      status: "error",
      message: "usage endpoint returned an invalid response body",
    },
  };
  const bodies = [
    ["malformed JSON", "{not json"],
    ["JSON null", "null"],
    ["a JSON string", '"oops"'],
    ["a JSON number", "42"],
  ] as const;

  it.each(bodies)("returns an error status for %s on the API-key path", async (_label, body) => {
    const h = harness(() => new Response(body, { status: 200 }));
    await expect(
      readKimiUsage({ fetchImpl: h.fetchImpl, now: () => NOW_MS, runtimeAuth: runtimeAuth(KEY) }),
    ).resolves.toEqual(invalid);
    expect(h.calls.map((c) => c.authorization)).toEqual(["Bearer " + KEY]);
  });

  it.each(bodies)("returns an error status for %s on the OAuth path", async (_label, body) => {
    const h = harness(() => new Response(body, { status: 200 }));
    await expect(
      readKimiUsage({
        fetchImpl: h.fetchImpl,
        now: () => NOW_MS,
        credentials: oauthJson(),
        runtimeAuth: runtimeAuth(undefined),
      }),
    ).resolves.toEqual(invalid);
    expect(h.calls.map((c) => c.authorization)).toEqual(["Bearer oauth-access"]);
  });

  it("still maps a valid quota response on both paths", async () => {
    for (const options of [
      { runtimeAuth: runtimeAuth(KEY) },
      { runtimeAuth: runtimeAuth(undefined), credentials: oauthJson() },
    ]) {
      const h = harness(() => new Response(JSON.stringify(usageBody()), { status: 200 }));
      const result = await readKimiUsage({ fetchImpl: h.fetchImpl, now: () => NOW_MS, ...options });
      expect(result).toMatchObject({ usage: { status: "ok" } });
    }
  });
});

describe("Kimi usage with invalid quota entries", () => {
  const invalid = {
    supported: true,
    usage: {
      accountEmail: null,
      planLabel: null,
      status: "error",
      message: "usage endpoint returned an invalid response body",
    },
  };
  const bodies = [
    ["a null quota entry", '{"usages":{"limit_5h":null}}'],
    ["a non-object quota entry", '{"usages":{"limit_7d":"oops"}}'],
    ["a non-object usages", '{"usages":"oops"}'],
    ["an array usages", '{"usages":[]}'],
  ] as const;
  const paths = [
    ["API-key", { runtimeAuth: runtimeAuth(KEY) }],
    ["OAuth", { runtimeAuth: runtimeAuth(undefined), credentials: oauthJson() }],
  ] as const;

  for (const [pathLabel, options] of paths) {
    it.each(bodies)(`returns an error status for %s on the ${pathLabel} path`, async (_label, body) => {
      const h = harness(() => new Response(body, { status: 200 }));
      await expect(
        readKimiUsage({ fetchImpl: h.fetchImpl, now: () => NOW_MS, ...options }),
      ).resolves.toEqual(invalid);
    });
  }

  it("still accepts empty quota objects, null usages and unknown extra fields", async () => {
    for (const body of [
      '{"usages":{"limit_5h":{}}}',
      '{"usages":{}}',
      '{"usages":null}',
      '{}',
      '{"usages":{"limit_5h":{"used_ratio":0.5}},"extra":[1]}',
    ]) {
      const h = harness(() => new Response(body, { status: 200 }));
      const result = await readKimiUsage({ fetchImpl: h.fetchImpl, now: () => NOW_MS, runtimeAuth: runtimeAuth(KEY) });
      expect(result).toMatchObject({ usage: { status: "ok" } });
    }
  });
});

// CodeRabbit review of PR #32 (df08ef6): the resolver picks the API-key
// endpoint when the legacy file has no OAuth token; if a token shows up before
// usage reads the file, the OAuth bearer must still go to the OAuth endpoint.
describe("Kimi usage binds an OAuth bearer to the OAuth endpoint", () => {
  it("sends a late-appearing OAuth token to the default OAuth endpoint, not the API-key endpoint", async () => {
    const h = harness(() => new Response(JSON.stringify(usageBody()), { status: 200 }));
    const result = await readKimiUsage({
      fetchImpl: h.fetchImpl,
      now: () => NOW_MS,
      credentials: oauthJson(),
      runtimeAuth: { ...runtimeAuth(KEY), apiKeyEndpoint: true },
    });
    expect(result).toMatchObject({ usage: { status: "ok" } });
    expect(h.calls).toEqual([
      { url: "https://api.kimi.com/coding/v1/usages", authorization: "Bearer oauth-access" },
    ]);
  });

  it("still sends the apiKey itself to the API-key endpoint", async () => {
    const h = harness(() => new Response(JSON.stringify(usageBody()), { status: 200 }));
    await readKimiUsage({
      fetchImpl: h.fetchImpl,
      now: () => NOW_MS,
      credentials: JSON.stringify({}),
      runtimeAuth: { ...runtimeAuth(KEY), apiKeyEndpoint: true },
    });
    expect(h.calls).toEqual([{ url: USAGE_URL, authorization: "Bearer " + KEY }]);
  });

  it("keeps a scoped provider endpoint for its OAuth token even when an apiKey is also present", async () => {
    const h = harness(() => new Response(JSON.stringify(usageBody()), { status: 200 }));
    await readKimiUsage({
      fetchImpl: h.fetchImpl,
      now: () => NOW_MS,
      credentials: oauthJson(),
      runtimeAuth: runtimeAuth(KEY),
    });
    expect(h.calls).toEqual([{ url: USAGE_URL, authorization: "Bearer oauth-access" }]);
  });
});

// CodeRabbit review of cf8924a: an API key must not be sent in cleartext to a
// non-loopback http: endpoint.
describe("Kimi API-key usage transport", () => {
  const withUrl = (url: string) => ({
    credentialPath: "/nonexistent/kimi-code.json",
    usageUrl: url,
    apiKey: KEY,
    apiKeyUsageUrl: url,
  });

  it("does not send the API key to a plain http endpoint outside loopback", async () => {
    const h = harness(() => new Response(JSON.stringify(usageBody()), { status: 200 }));
    const result = await readKimiUsage({
      fetchImpl: h.fetchImpl,
      now: () => NOW_MS,
      runtimeAuth: withUrl("http://kimi.example.test/coding/v1/usages"),
    });
    expect(result).toMatchObject({
      usage: {
        status: "error",
        message: "Kimi API key usage endpoint must use https (http is allowed only for localhost).",
      },
    });
    expect(h.calls).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it.each([
    "http://localhost:8080/v1/usages",
    "http://127.0.0.1:8080/v1/usages",
    "http://[::1]:8080/v1/usages",
    "https://kimi.example.test/coding/v1/usages",
  ])("sends the API key to %s", async (url) => {
    const h = harness(() => new Response(JSON.stringify(usageBody()), { status: 200 }));
    const result = await readKimiUsage({ fetchImpl: h.fetchImpl, now: () => NOW_MS, runtimeAuth: withUrl(url) });
    expect(result).toMatchObject({ usage: { status: "ok" } });
    expect(h.calls).toEqual([{ url, authorization: "Bearer " + KEY }]);
  });
});
