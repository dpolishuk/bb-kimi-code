import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  isKimiDiscoveryGuess,
  resolveKimiRuntimeAuth,
  type KimiRuntimeAuth,
} from "./kimi-runtime-auth.js";

export interface KimiAccountInput {
  credentials: string | undefined;
  configToml: string | undefined;
  now: number;
}

// Kimi OAuth token files contain a bare token set:
// { access_token, refresh_token?, expires_at (epoch seconds), scope,
// token_type, expires_in }. The access token JWT carries no email claim, so the
// account email is always null.
export function readKimiAccount(
  input: KimiAccountInput,
): { email: string | null } | null {
  if (hasValidCredential(input.credentials, input.now)) {
    return { email: null };
  }
  if (hasConfiguredApiKey(input.configToml)) {
    return { email: null };
  }
  return null;
}

export function hasValidCredential(
  credentials: string | undefined,
  now: number,
): boolean {
  if (credentials === undefined) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(credentials);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return false;
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.access_token !== "string" ||
    record.access_token.length === 0
  ) {
    return false;
  }
  const expiresAt = record.expires_at;
  if (typeof expiresAt === "number" && expiresAt * 1000 > now) {
    return true;
  }
  // kimi refreshes the access token on launch when a refresh token exists.
  return (
    typeof record.refresh_token === "string" && record.refresh_token.length > 0
  );
}

function hasConfiguredApiKey(configToml: string | undefined): boolean {
  if (configToml === undefined) {
    return false;
  }
  return /^\s*api_key\s*=\s*"[^"]+"/m.test(configToml);
}

export async function readKimiAccountFromDisk(options: {
  runtimeAuth?: KimiRuntimeAuth;
} = {}): Promise<{
  email: string | null;
} | null> {
  const home = homedir();
  const runtimeAuth = options.runtimeAuth ?? (await resolveKimiRuntimeAuth());
  const [credentials, configToml] = await Promise.all([
    readFile(runtimeAuth.credentialPath, "utf8").catch(
      () => undefined,
    ),
    readFile(join(home, ".kimi-code", "config.toml"), "utf8").catch(
      () => undefined,
    ),
  ]);
  const account = readKimiAccount({ credentials, configToml, now: Date.now() });
  // Discovery failed (timeout, still running past the caller's wait, spawn
  // failure) and no last-good mapping exists: the legacy default file being
  // absent, or present without a usable credential, does not prove the user is
  // signed out (issue #29): the real scoped file is unknown either way.
  // Throwing maps to provider health status "unknown" in the ACP bridge, instead of
  // "unauthenticated" which `null` would produce.
  if (account === null && isKimiDiscoveryGuess(runtimeAuth)) {
    throw new KimiDiscoveryUnavailableError();
  }
  return account;
}

export class KimiDiscoveryUnavailableError extends Error {
  constructor() {
    super(
      "Kimi provider discovery failed; could not determine the credential file. Retry.",
    );
    this.name = "KimiDiscoveryUnavailableError";
  }
}
