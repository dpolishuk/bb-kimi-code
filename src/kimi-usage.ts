import { z } from "zod";
import type { ProviderUsageResult } from "@get-bb/plugin-sdk/provider-bridge";

import {
  accessTokenOf,
  isExpired,
  needsRefresh,
  parseCredentials,
  readCredentialsFile,
  refreshKimiAccessToken,
  refreshTokenOf,
} from "./kimi-oauth-refresh.js";
import {
  isKimiDiscoveryGuess,
  isKimiResolvedAfterConfigChange,
  isKimiUnboundFallback,
  resolveKimiRuntimeAuth,
  type KimiRuntimeAuth,
} from "./kimi-runtime-auth.js";
import { hasValidCredential } from "./kimi-account.js";

interface UsageOptions {
  fetchImpl?: typeof fetch;
  credentials?: string;
  runtimeAuth?: KimiRuntimeAuth;
  now?: () => number;
  // Accepted for compatibility. An unbound legacy fallback is never refreshed,
  // whatever the caller: provider/usage carries no flag that separates a
  // user-initiated read from a background maintenance read.
  skipUnboundFallbackRefresh?: boolean;
  // Quota gate: an unbound fallback may point at another local account, so its
  // legacy OAuth usage must not veto a turn. With this set, such a read returns
  // a retryable error instead of the legacy windows (the gate then lets the
  // turn through). A configured API key is still tried first.
  ignoreUnboundFallbackUsage?: boolean;
}

type UsagePayload = Extract<ProviderUsageResult, { supported: true }>["usage"];
type UsageWindow = Extract<UsagePayload, { status: "ok" }>["windows"][number];

const DEFAULT_OAUTH_USAGE_URL = "https://api.kimi.com/coding/v1/usages";

const EXPIRED: ProviderUsageResult = { supported: true, usage: { status: "expired" } };

// Kimi access tokens live 15 minutes and the CLI refreshes them only while it
// runs (issue #11). The probe therefore refreshes an expiring token itself,
// and after a 401/403 refreshes once and retries once — never more.
export async function readKimiUsage(options: UsageOptions = {}): Promise<ProviderUsageResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const runtimeAuth = options.runtimeAuth ?? (await resolveKimiRuntimeAuth());
  // A result resolved after config.toml changed during this call's discovery
  // may describe the successor account rather than the one the caller started
  // with, so the quota gate treats it like an unbound fallback: no refresh,
  // and its usage (OAuth or API key) does not veto a turn.
  const gateAfterConfigChange =
    options.ignoreUnboundFallbackUsage === true &&
    isKimiResolvedAfterConfigChange(runtimeAuth);
  const notBoundError = (): ProviderUsageResult =>
    errorUsage(
      "Kimi provider discovery failed; the fallback credential is not bound to this account. Retry.",
    );
  if (gateAfterConfigChange) return notBoundError();
  const rawCredentials =
    options.credentials ?? (await readCredentialsFile(runtimeAuth.credentialPath));
  const credentials = parseCredentials(rawCredentials);
  let token = accessTokenOf(credentials);
  if (credentials === undefined || token === undefined) {
    // No OAuth session: a configured API key is a static Bearer token. It has
    // nothing to refresh, so it never touches the OAuth endpoint.
    if (runtimeAuth.apiKey !== undefined) {
      return await readWithApiKey(fetchImpl, runtimeAuth.apiKeyUsageUrl ?? runtimeAuth.usageUrl, runtimeAuth.apiKey);
    }
    // Discovery failed and there is no last-good mapping: the legacy default
    // file being absent, or present without an access token, does not prove
    // the user is signed out (issue #29). A guess whose legacy file holds a
    // usable token is still used: that is the legacy/API-key login's file.
    if (isKimiDiscoveryGuess(runtimeAuth)) {
      return errorUsage(
        "Kimi provider discovery failed; could not determine the credential file. Retry.",
      );
    }
    return { supported: true, usage: { status: "unauthenticated" } };
  }
  // A discovery guess points at the legacy default file. If that file holds an
  // access token that is expired (or has no expiry) and no refresh token, the
  // credential is unusable: the account path already treats it so and reports
  // health "unknown". Without this check the probe would be rejected and usage
  // would report "expired" instead of the retryable discovery error (#29).
  if (
    isKimiDiscoveryGuess(runtimeAuth) &&
    !hasValidCredential(rawCredentials, now())
  ) {
    if (runtimeAuth.apiKey !== undefined) {
      return await readWithApiKey(fetchImpl, runtimeAuth.apiKeyUsageUrl ?? runtimeAuth.usageUrl, runtimeAuth.apiKey);
    }
    return errorUsage(
      "Kimi provider discovery failed; could not determine the credential file. Retry.",
    );
  }
  // An unbound fallback (legacy guess or config fallback after a failed
  // discovery, or the legacy path after a rediscovery found no managed
  // provider) may belong to another local account. Refreshing it would rotate
  // that account's refresh token, so no usage read refreshes it.
  const unboundFallback = isKimiUnboundFallback(runtimeAuth);
  const canRefresh =
    refreshTokenOf(credentials) !== undefined && !unboundFallback;
  const refresh = (staleAccessToken: string, force: boolean) =>
    refreshKimiAccessToken({
      credentialPath: runtimeAuth.credentialPath,
      ...(runtimeAuth.oauthHost === undefined ? {} : { oauthHost: runtimeAuth.oauthHost }),
      fetchImpl,
      now,
      staleAccessToken,
      force,
    });

  // The legacy OAuth token of an unbound fallback is not refreshed and may
  // belong to another local account. A configured API key is the account's own
  // credential, so try it before giving up on the legacy token.
  const unboundApiKeyUsage = async (): Promise<ProviderUsageResult | undefined> =>
    runtimeAuth.apiKey === undefined
      ? undefined
      : await readWithApiKey(
          fetchImpl,
          runtimeAuth.apiKeyUsageUrl ?? runtimeAuth.usageUrl,
          runtimeAuth.apiKey,
        );

  let refreshed = false;
  if (unboundFallback && isExpired(credentials, now())) {
    return (
      (await unboundApiKeyUsage()) ??
      errorUsage(
        "Kimi provider discovery failed; the fallback credential is expired and is not refreshed. Retry.",
      )
    );
  }
  if (unboundFallback && options.ignoreUnboundFallbackUsage === true) {
    // The legacy windows are not trusted for gating; the configured API key's
    // own usage still is.
    return (await unboundApiKeyUsage()) ?? notBoundError();
  }
  if (canRefresh && needsRefresh(credentials, now())) {
    const outcome = await refresh(token, false);
    if (outcome.kind === "refreshed") {
      token = outcome.accessToken;
      refreshed = true;
    } else if (outcome.kind === "unauthorized") {
      return EXPIRED;
    } else if (isExpired(credentials, now())) {
      return errorUsage(outcome.message);
    }
    // A transient failure while the old token still has minutes left: use it.
  }

  // Bind the OAuth bearer to its own endpoint: if this usageUrl was chosen as
  // the API-key provider's endpoint (no OAuth token in the legacy file when the
  // resolver looked) and an OAuth token is present now, send it to the default
  // OAuth endpoint, never to the API-key endpoint.
  const oauthUsageUrl =
    runtimeAuth.apiKeyEndpoint === true ? DEFAULT_OAUTH_USAGE_URL : runtimeAuth.usageUrl;
  let response = await probe(fetchImpl, oauthUsageUrl, token);
  if (isRejected(response) && canRefresh && !refreshed) {
    const outcome = await refresh(token, true);
    if (outcome.kind === "unauthorized") return EXPIRED;
    if (outcome.kind === "failed") return errorUsage(outcome.message);
    response = await probe(fetchImpl, oauthUsageUrl, outcome.accessToken);
  }
  if (response instanceof Error) return errorUsage(response.message);
  if (isRejected(response) && unboundFallback) {
    return (
      (await unboundApiKeyUsage()) ??
      errorUsage(
        "Kimi provider discovery failed; the fallback credential was rejected and is not refreshed. Retry.",
      )
    );
  }
  if (isRejected(response)) return EXPIRED;
  if (!response.ok) {
    return errorUsage(`usage endpoint returned HTTP ${response.status}`);
  }

  const payload = await readUsagePayload(response);
  if (payload === INVALID_BODY) {
    return errorUsage("usage endpoint returned an invalid response body");
  }
  return { supported: true, usage: mapQuota(payload) };
}

async function readWithApiKey(
  fetchImpl: typeof fetch,
  usageUrl: string,
  apiKey: string,
): Promise<ProviderUsageResult> {
  // The API key is a long-lived secret: never send it in cleartext over the
  // network. Plain http: is accepted only for a loopback endpoint.
  if (!isSafeApiKeyTransport(usageUrl)) {
    return errorUsage(
      "Kimi API key usage endpoint must use https (http is allowed only for localhost).",
    );
  }
  const response = await probe(fetchImpl, usageUrl, apiKey);
  if (response instanceof Error) {
    return errorUsage(response.message.split(apiKey).join("[redacted]"));
  }
  if (isRejected(response)) {
    return errorUsage(`Kimi API key was rejected (HTTP ${response.status})`);
  }
  if (!response.ok) {
    return errorUsage(`usage endpoint returned HTTP ${response.status}`);
  }
  const payload = await readUsagePayload(response);
  if (payload === INVALID_BODY) {
    return errorUsage("usage endpoint returned an invalid response body");
  }
  return { supported: true, usage: mapQuota(payload) };
}

function isSafeApiKeyTransport(usageUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(usageUrl);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

async function probe(
  fetchImpl: typeof fetch,
  usageUrl: string,
  token: string,
): Promise<Response | Error> {
  try {
    return await fetchImpl(usageUrl, {
      headers: { authorization: `Bearer ${token}` },
    });
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function isRejected(response: Response | Error): boolean {
  return !(response instanceof Error) && (response.status === 401 || response.status === 403);
}

const INVALID_BODY = Symbol("invalid usage body");

// Quota entries are objects (`{ used_ratio, reset_time }`); anything else, such
// as `null`, would make mapQuota throw. Unknown fields are allowed.
const quotaEntrySchema = z.looseObject({});
const usageBodySchema = z.looseObject({
  usages: z.record(z.string(), quotaEntrySchema).nullable().optional(),
});

// A 200 with a malformed JSON body, with JSON `null` / a non-object, or with a
// `usages` value or quota entry that is not an object, is an error status
// rather than a rejection of the usage read.
async function readUsagePayload(response: Response): Promise<unknown> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return INVALID_BODY;
  }
  if (!usageBodySchema.safeParse(payload).success) return INVALID_BODY;
  return payload;
}

function errorUsage(message: string): ProviderUsageResult {
  return {
    supported: true,
    usage: { accountEmail: null, planLabel: null, status: "error", message },
  };
}

function mapQuota(payload: unknown): UsagePayload {
  const root = payload as {
    usages?: Record<string, { used_ratio?: unknown; reset_time?: unknown }>;
    boosterWallet?: unknown;
  };
  const windows: UsageWindow[] = [];
  const labels = [
    ["limit_5h", "5h limit"],
    ["limit_7d", "Weekly limit"],
    ["limit_month_total", "Monthly limit"],
    ["limit_month_code", "Monthly code limit"],
  ] as const;
  for (const [key, label] of labels) {
    const entry = root.usages?.[key];
    if (entry !== undefined && typeof entry.used_ratio === "number") {
      windows.push({
        label,
        resetsAt: typeof entry.reset_time === "string" ? entry.reset_time : null,
        usedPercent: entry.used_ratio * 100,
      });
    }
  }
  const cost = readBoosterCost(root.boosterWallet);
  if (cost !== undefined) {
    windows.push({
      label: "Booster wallet",
      resetsAt: null,
      usedPercent: cost.totalCents > 0 ? (cost.usedCents / cost.totalCents) * 100 : 0,
      cost: { limitUsdCents: cost.limitCents, usedUsdCents: cost.usedCents },
    });
  }
  return { accountEmail: null, planLabel: null, status: "ok", windows };
}

function readBoosterCost(
  raw: unknown,
): { limitCents: number; usedCents: number; totalCents: number } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const wallet = raw as {
    balance?: { amount?: unknown };
    monthlyChargeLimit?: { priceInCents?: unknown };
    monthlyUsed?: { priceInCents?: unknown };
  };
  const limit = wallet.monthlyChargeLimit?.priceInCents;
  const used = wallet.monthlyUsed?.priceInCents;
  const total = wallet.balance?.amount;
  if (
    typeof limit !== "number" ||
    typeof used !== "number" ||
    typeof total !== "number"
  ) {
    return undefined;
  }
  return { limitCents: limit, usedCents: used, totalCents: total };
}
