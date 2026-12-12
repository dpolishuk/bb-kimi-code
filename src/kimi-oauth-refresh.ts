import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, chmod, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import lockfile from "proper-lockfile";

// OAuth refresh contract of the official Kimi Code CLI, pinned from
// MoonshotAI/kimi-code@2c23a7cce15492b98874c4aa4d1d850dec0cfee1
// packages/oauth/src: constants.ts (host + client id), oauth.ts
// (refreshAccessToken / tokenFromResponse), oauth-manager.ts (refresh
// threshold, cross-process lock, invalid_grant recovery) and storage.ts
// (atomic 0600 write). See knowledge/contracts/kimi-oauth-refresh.md.
export const KIMI_CODE_OAUTH_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
export const DEFAULT_KIMI_CODE_OAUTH_HOST = "https://auth.kimi.com";

const MIN_REFRESH_THRESHOLD_SECONDS = 300;
const REFRESH_THRESHOLD_RATIO = 0.5;
const REFRESH_HTTP_TIMEOUT_MS = 15_000;
const INVALID_GRANT_RECHECK_DELAY_MS = 100;
// Same stale window as the CLI; a bounded wait (~10s) instead of the CLI's
// two minutes, because a usage probe must not hang the provider card.
const LOCK_OPTIONS = {
  retries: { retries: 20, factor: 1, minTimeout: 250, maxTimeout: 500 },
  stale: 5_000,
  realpath: false,
} as const;

export type CredentialRecord = Record<string, unknown>;

export type KimiRefreshOutcome =
  | { kind: "refreshed"; accessToken: string }
  | { kind: "unauthorized" }
  | { kind: "failed"; message: string };

export interface KimiRefreshOptions {
  credentialPath: string;
  oauthHost?: string;
  fetchImpl: typeof fetch;
  now: () => number;
  // Access token the caller already tried (or is about to try). A different
  // token on disk means someone else (the Kimi CLI) refreshed meanwhile.
  staleAccessToken: string;
  // true after the usage endpoint rejected staleAccessToken (401/403).
  force: boolean;
}

export function parseCredentials(raw: string | undefined): CredentialRecord | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as CredentialRecord)
      : undefined;
  } catch {
    return undefined;
  }
}

export function accessTokenOf(record: CredentialRecord | undefined): string | undefined {
  return nonEmptyString(record?.access_token);
}

export function refreshTokenOf(record: CredentialRecord | undefined): string | undefined {
  return nonEmptyString(record?.refresh_token);
}

// Mirrors OAuthManager.shouldRefreshToken: refresh once less than
// max(300s, expires_in * 0.5) remains; an unknown expiry never pre-refreshes.
export function needsRefresh(record: CredentialRecord, nowMs: number): boolean {
  const expiresAt = record.expires_at;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= 0) {
    return false;
  }
  const expiresIn = typeof record.expires_in === "number" ? record.expires_in : 0;
  const threshold =
    expiresIn > 0
      ? Math.max(MIN_REFRESH_THRESHOLD_SECONDS, expiresIn * REFRESH_THRESHOLD_RATIO)
      : MIN_REFRESH_THRESHOLD_SECONDS;
  return expiresAt - Math.floor(nowMs / 1000) < threshold;
}

export function isExpired(record: CredentialRecord, nowMs: number): boolean {
  const expiresAt = record.expires_at;
  return typeof expiresAt === "number" && expiresAt > 0 && expiresAt * 1000 <= nowMs;
}

export function resolveKimiOAuthHost(
  configured: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const host =
    configured ?? env.KIMI_CODE_OAUTH_HOST ?? env.KIMI_OAUTH_HOST ?? DEFAULT_KIMI_CODE_OAUTH_HOST;
  return host.replace(/\/+$/u, "");
}

export async function readCredentialsFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

export async function refreshKimiAccessToken(
  options: KimiRefreshOptions,
): Promise<KimiRefreshOutcome> {
  let release: () => Promise<void>;
  try {
    release = await acquireRefreshLock(options.credentialPath);
  } catch {
    return { kind: "failed", message: "Kimi token refresh is busy; try again shortly." };
  }
  try {
    return await refreshUnderLock(options);
  } finally {
    await release();
  }
}

async function refreshUnderLock(options: KimiRefreshOptions): Promise<KimiRefreshOutcome> {
  // Re-read under the lock: the CLI may have rotated the token set while we
  // waited, and its refresh_token is single-use.
  const current = parseCredentials(await readCredentialsFile(options.credentialPath));
  const currentAccess = accessTokenOf(current);
  if (current === undefined || currentAccess === undefined) return { kind: "unauthorized" };
  if (currentAccess !== options.staleAccessToken) {
    if (options.force || !needsRefresh(current, options.now())) {
      return { kind: "refreshed", accessToken: currentAccess };
    }
  } else if (!options.force && !needsRefresh(current, options.now())) {
    return { kind: "refreshed", accessToken: currentAccess };
  }
  const refreshToken = refreshTokenOf(current);
  if (refreshToken === undefined) return { kind: "unauthorized" };

  const url = `${resolveKimiOAuthHost(options.oauthHost)}/api/oauth/token`;
  let response: Response;
  try {
    response = await options.fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        client_id: KIMI_CODE_OAUTH_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString(),
      signal: AbortSignal.timeout(REFRESH_HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    // Fetch errors describe the transport, never the form body.
    return {
      kind: "failed",
      message: `Kimi token refresh failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const data = await readJsonObject(response);

  if (response.status === 200 && nonEmptyString(data.access_token) !== undefined) {
    const next = tokenFromResponse(data, options.now());
    if (next === undefined) {
      return { kind: "failed", message: "Kimi token refresh returned an incomplete token set." };
    }
    const merged: CredentialRecord = { ...current, ...next };
    try {
      await writeCredentialsAtomically(options.credentialPath, merged);
    } catch {
      // The rotated refresh token is lost for the CLI, but the access token
      // is valid now — same trade-off as the CLI's volatile token.
    }
    return { kind: "refreshed", accessToken: next.access_token };
  }

  const code = errorCode(data);
  if (response.status === 401 || response.status === 403 || code === "invalid_grant") {
    // The CLI (or another bb host process) may have used this refresh token
    // first. Give its write a moment, then adopt its rotated set.
    await new Promise((resolve) => setTimeout(resolve, INVALID_GRANT_RECHECK_DELAY_MS));
    const recovered = parseCredentials(await readCredentialsFile(options.credentialPath));
    const recoveredAccess = accessTokenOf(recovered);
    if (
      recoveredAccess !== undefined &&
      refreshTokenOf(recovered) !== refreshToken &&
      recoveredAccess !== options.staleAccessToken
    ) {
      return { kind: "refreshed", accessToken: recoveredAccess };
    }
    return { kind: "unauthorized" };
  }
  return {
    kind: "failed",
    message: `Kimi token refresh failed (HTTP ${response.status}).`,
  };
}

interface TokenWire {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  expires_in: number;
  scope: string;
  token_type: string;
}

// Mirrors tokenFromResponse in the CLI: refresh_token and a positive
// expires_in are required; expires_at is computed locally.
function tokenFromResponse(data: Record<string, unknown>, nowMs: number): TokenWire | undefined {
  const accessToken = nonEmptyString(data.access_token);
  const refreshToken = nonEmptyString(data.refresh_token);
  const expiresIn = Number(data.expires_in);
  if (accessToken === undefined || refreshToken === undefined) return undefined;
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) return undefined;
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: Math.floor(nowMs / 1000) + expiresIn,
    expires_in: expiresIn,
    scope: typeof data.scope === "string" ? data.scope : "",
    token_type: typeof data.token_type === "string" ? data.token_type : "Bearer",
  };
}

async function readJsonObject(response: Response): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await response.json();
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function errorCode(data: Record<string, unknown>): string | undefined {
  const error = data.error;
  if (typeof error === "object" && error !== null) {
    const nested = nonEmptyString((error as Record<string, unknown>).code);
    if (nested !== undefined) return nested;
  }
  return nonEmptyString(data.code) ?? nonEmptyString(error);
}

// Same write discipline as the CLI's FileTokenStorage.save: sibling tmp file
// created 0600, fsync, chmod 0600, rename over the target.
async function writeCredentialsAtomically(path: string, record: CredentialRecord): Promise<void> {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  const handle = await open(tmp, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

// The CLI serializes refreshes with proper-lockfile on
// <kimi home>/oauth/<credential name> (not on Windows, and not when
// KIMI_DISABLE_OAUTH_LOCK=1). Taking the same lock keeps a single-use
// refresh token from being spent twice.
async function acquireRefreshLock(credentialPath: string): Promise<() => Promise<void>> {
  if (process.platform === "win32" || process.env.KIMI_DISABLE_OAUTH_LOCK === "1") {
    return async () => {};
  }
  const kimiHome = dirname(dirname(credentialPath));
  const name = basename(credentialPath).replace(/\.json$/u, "");
  const target = join(kimiHome, "oauth", name);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, "", { flag: "a" });
  const release = await lockfile.lock(target, LOCK_OPTIONS);
  return async () => {
    try {
      await release();
    } catch {
      // already released or compromised; nothing to clean up
    }
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
