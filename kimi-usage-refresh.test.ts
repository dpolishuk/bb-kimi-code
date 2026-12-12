import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readKimiUsage } from "./src/kimi-usage.js";

// Contract pinned from the official Kimi Code CLI OAuth package
// (MoonshotAI/kimi-code@2c23a7cce15492b98874c4aa4d1d850dec0cfee1,
// packages/oauth/src/{constants,oauth,oauth-manager,storage}.ts).
const CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const DEFAULT_OAUTH_HOST = "https://auth.kimi.com";
const USAGE_URL = "https://kimi.example.test/coding/v1/usages";
const NOW_MS = Date.UTC(2026, 11, 12, 12, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);

interface Call {
  url: string;
  init?: RequestInit;
}

let home: string;
let credentialPath: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kimi-usage-refresh-"));
  const dir = join(home, ".kimi-code", "credentials");
  mkdirSync(dir, { recursive: true });
  credentialPath = join(dir, "kimi-code.json");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function writeCredentials(record: Record<string, unknown>): void {
  writeFileSync(credentialPath, JSON.stringify(record), { mode: 0o600 });
}

function readCredentials(): Record<string, unknown> {
  return JSON.parse(readFileSync(credentialPath, "utf8")) as Record<string, unknown>;
}

function tokenSet(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    access_token: "old-access",
    refresh_token: "old-refresh",
    expires_at: NOW_S + 60,
    expires_in: 900,
    scope: "kimi-code",
    token_type: "Bearer",
    ...overrides,
  };
}

const okUsage = () =>
  new Response(JSON.stringify({ usages: { limit_5h: { used_ratio: 0.5 } } }), {
    status: 200,
  });

const rotated = (overrides: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 900,
      scope: "kimi-code",
      token_type: "Bearer",
      ...overrides,
    }),
    { status: 200 },
  );

function harness(routes: {
  oauth?: (call: Call, index: number) => Response | Promise<Response>;
  usage: (call: Call, index: number) => Response | Promise<Response>;
}) {
  const oauthCalls: Call[] = [];
  const usageCalls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const call = { url, init };
    if (url === USAGE_URL) {
      usageCalls.push(call);
      return routes.usage(call, usageCalls.length - 1);
    }
    oauthCalls.push(call);
    if (routes.oauth === undefined) throw new Error("unexpected OAuth call");
    return routes.oauth(call, oauthCalls.length - 1);
  }) as typeof fetch;
  return { fetchImpl, oauthCalls, usageCalls };
}

const bearer = (call: Call) =>
  new Headers(call.init?.headers).get("authorization");

function read(fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) {
  return readKimiUsage({
    fetchImpl,
    now: () => NOW_MS,
    runtimeAuth: { credentialPath, usageUrl: USAGE_URL, ...extra },
  });
}

describe("Kimi usage OAuth token refresh (issue #11)", () => {
  it("refreshes an expiring access token before probing usage and persists the rotated set", async () => {
    writeCredentials(tokenSet({ custom_field: "kept" }));
    const h = harness({ oauth: () => rotated(), usage: () => okUsage() });

    const result = await read(h.fetchImpl);

    expect(result).toMatchObject({ usage: { status: "ok" } });
    expect(h.oauthCalls).toHaveLength(1);
    const call = h.oauthCalls[0]!;
    expect(call.url).toBe(DEFAULT_OAUTH_HOST + "/api/oauth/token");
    expect(call.init?.method).toBe("POST");
    expect(new Headers(call.init?.headers).get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    const body = new URLSearchParams(String(call.init?.body));
    expect(Object.fromEntries(body)).toEqual({
      client_id: CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: "old-refresh",
    });
    expect(h.usageCalls.map(bearer)).toEqual(["Bearer new-access"]);

    expect(readCredentials()).toEqual({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_at: NOW_S + 900,
      expires_in: 900,
      scope: "kimi-code",
      token_type: "Bearer",
      custom_field: "kept",
    });
    if (process.platform !== "win32") {
      expect(statSync(credentialPath).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(join(home, ".kimi-code", "credentials"))).toEqual(["kimi-code.json"]);
  });

  it("does not refresh a token with more than the CLI refresh threshold left", async () => {
    // CLI threshold: max(300s, expires_in * 0.5) -> 450s for a 900s token.
    writeCredentials(tokenSet({ expires_at: NOW_S + 600 }));
    const h = harness({ usage: () => okUsage() });

    await expect(read(h.fetchImpl)).resolves.toMatchObject({ usage: { status: "ok" } });
    expect(h.oauthCalls).toHaveLength(0);
    expect(h.usageCalls.map(bearer)).toEqual(["Bearer old-access"]);
  });

  it("refreshes and retries exactly once when usage answers 401", async () => {
    writeCredentials(tokenSet({ expires_at: NOW_S + 800 }));
    const h = harness({
      oauth: () => rotated(),
      usage: (_call, index) => (index === 0 ? new Response("", { status: 401 }) : okUsage()),
    });

    await expect(read(h.fetchImpl)).resolves.toMatchObject({ usage: { status: "ok" } });
    expect(h.oauthCalls).toHaveLength(1);
    expect(h.usageCalls.map(bearer)).toEqual(["Bearer old-access", "Bearer new-access"]);
    expect(readCredentials()).toMatchObject({ access_token: "new-access" });
  });

  it("treats 403 like 401 and reports expired when the retried probe is still rejected", async () => {
    writeCredentials(tokenSet({ expires_at: NOW_S + 800 }));
    const h = harness({
      oauth: () => rotated(),
      usage: () => new Response("", { status: 403 }),
    });

    await expect(read(h.fetchImpl)).resolves.toEqual({
      supported: true,
      usage: { status: "expired" },
    });
    expect(h.oauthCalls).toHaveLength(1);
    expect(h.usageCalls).toHaveLength(2);
  });

  it("reports expired without an OAuth call when there is no refresh_token", async () => {
    writeCredentials({ access_token: "old-access", expires_at: NOW_S - 10, expires_in: 900 });
    const h = harness({ usage: () => new Response("", { status: 401 }) });

    await expect(read(h.fetchImpl)).resolves.toEqual({
      supported: true,
      usage: { status: "expired" },
    });
    expect(h.oauthCalls).toHaveLength(0);
  });

  it("maps invalid_grant to expired and leaves the credential file untouched", async () => {
    const original = tokenSet({ expires_at: NOW_S - 10 });
    writeCredentials(original);
    const h = harness({
      oauth: () =>
        new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
      usage: () => new Response("", { status: 401 }),
    });

    await expect(read(h.fetchImpl)).resolves.toEqual({
      supported: true,
      usage: { status: "expired" },
    });
    expect(readCredentials()).toEqual(original);
  });

  it("maps other refresh failures of an already expired token to error without leaking tokens", async () => {
    writeCredentials(tokenSet({ expires_at: NOW_S - 10 }));
    const h = harness({
      oauth: () => new Response("upstream down old-refresh", { status: 500 }),
      usage: () => new Response("", { status: 401 }),
    });

    const result = await read(h.fetchImpl);
    const usage = (result as { usage: { status: string; message?: string } }).usage;
    expect(usage.status).toBe("error");
    expect(usage.message).toContain("HTTP 500");
    expect(JSON.stringify(result)).not.toMatch(/old-refresh|old-access/);
    expect(h.usageCalls).toHaveLength(0);
  });

  it("keeps using a still-valid token when a pre-emptive refresh fails transiently", async () => {
    writeCredentials(tokenSet({ expires_at: NOW_S + 60 }));
    const h = harness({
      oauth: () => {
        throw new Error("offline");
      },
      usage: () => okUsage(),
    });

    await expect(read(h.fetchImpl)).resolves.toMatchObject({ usage: { status: "ok" } });
    expect(h.usageCalls.map(bearer)).toEqual(["Bearer old-access"]);
    expect(readCredentials()).toMatchObject({ refresh_token: "old-refresh" });
  });

  it("reuses a token the Kimi CLI rotated while it held the shared refresh lock", async () => {
    if (process.platform === "win32") return; // the CLI does not lock on Windows
    writeCredentials(tokenSet({ expires_at: NOW_S + 60 }));
    const lockTarget = join(home, ".kimi-code", "oauth", "kimi-code");
    mkdirSync(join(home, ".kimi-code", "oauth"), { recursive: true });
    writeFileSync(lockTarget, "");
    const release = await lockfile.lock(lockTarget, { stale: 5_000, realpath: false });
    const h = harness({ usage: () => okUsage() });

    const pending = read(h.fetchImpl);
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeCredentials(
      tokenSet({ access_token: "cli-access", refresh_token: "cli-refresh", expires_at: NOW_S + 900 }),
    );
    await release();

    await expect(pending).resolves.toMatchObject({ usage: { status: "ok" } });
    expect(h.oauthCalls).toHaveLength(0);
    expect(h.usageCalls.map(bearer)).toEqual(["Bearer cli-access"]);
    expect(existsSync(lockTarget + ".lock")).toBe(false);
  });

  it("recovers when invalid_grant came from a refresh token the CLI rotated concurrently", async () => {
    writeCredentials(tokenSet({ expires_at: NOW_S - 10 }));
    const h = harness({
      oauth: () => {
        writeCredentials(
          tokenSet({ access_token: "cli-access", refresh_token: "cli-refresh", expires_at: NOW_S + 900 }),
        );
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      },
      usage: () => okUsage(),
    });

    await expect(read(h.fetchImpl)).resolves.toMatchObject({ usage: { status: "ok" } });
    expect(h.usageCalls.map(bearer)).toEqual(["Bearer cli-access"]);
  });

  it("uses the OAuth host configured for the managed provider", async () => {
    writeCredentials(tokenSet());
    const h = harness({ oauth: () => rotated(), usage: () => okUsage() });

    await read(h.fetchImpl, { oauthHost: "https://auth.kimi.example.test/" });
    expect(h.oauthCalls[0]?.url).toBe("https://auth.kimi.example.test/api/oauth/token");
  });
});
