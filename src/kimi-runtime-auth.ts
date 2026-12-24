import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix } from "node:path";

import {
  experimental_killPortableProcess as killPortableProcess,
  experimental_spawnPortableProcess as spawnPortableProcess,
  withoutBridgeRuntimeEnv,
} from "@get-bb/plugin-sdk/provider-bridge";

import {
  accessTokenOf,
  parseCredentials,
  readCredentialsFile,
} from "./kimi-oauth-refresh.js";
import { readTomlDocument } from "./kimi-model-config.js";

const DEFAULT_BASE_URL = "https://api.kimi.com/coding/v1";
const PROVIDER_LIST_TIMEOUT_MS = 5_000;
const PROVIDER_LIST_KILL_ESCALATION_MS = 250;
const PROVIDER_LIST_CACHE_TTL_MS = 5 * 60_000;
const PROVIDER_LIST_MAX_BYTES = 1_000_000;

export interface KimiRuntimeAuth {
  credentialPath: string;
  usageUrl: string;
  // OAuth host persisted on the managed provider (`oauth.oauthHost`); absent
  // means the CLI default (env override or https://auth.kimi.com).
  oauthHost?: string;
  // API key of the managed provider (`apiKey` in `kimi provider list --json`,
  // `api_key` in config.toml). A secret: it is only ever used as the Bearer
  // token of the usage probe when no OAuth access token is available.
  apiKey?: string;
}

interface ResolveOptions {
  home?: string;
  readProviderList?: () => Promise<unknown>;
  // Raw config.toml text; used only when provider discovery fails.
  readConfigToml?: () => Promise<string | undefined>;
}

export interface KimiRuntimeAuthDiscoveryOptions {
  timeoutMs?: number;
  killEscalationMs?: number;
  cacheTtlMs?: number;
}

export interface KimiRuntimeAuthResolver {
  resolveKimiRuntimeAuth(options?: ResolveOptions): Promise<KimiRuntimeAuth>;
}

export function createKimiRuntimeAuthResolver(
  discovery: KimiRuntimeAuthDiscoveryOptions = {},
): KimiRuntimeAuthResolver {
  const timeoutMs = discovery.timeoutMs ?? PROVIDER_LIST_TIMEOUT_MS;
  const killEscalationMs =
    discovery.killEscalationMs ?? PROVIDER_LIST_KILL_ESCALATION_MS;
  const cacheTtlMs = discovery.cacheTtlMs ?? PROVIDER_LIST_CACHE_TTL_MS;
  let cache:
    | { fingerprint: string; expiresAtMs: number; promise: Promise<string> }
    | undefined;

  // Discovery spawns a process, so the raw payload is reused for a short TTL
  // instead of re-running `kimi provider list --json` on every turn, usage and
  // account read; concurrent callers share the in-flight process. A changed
  // binary/config environment invalidates immediately, and a failed discovery
  // is never cached, so the next call retries exactly as before the cache
  // existed. Only provider discovery is cached — usage API results never are.
  const readProviderListCached = (): Promise<string> => {
    const fingerprint = discoveryFingerprint();
    const now = Date.now();
    if (
      cache !== undefined &&
      cache.fingerprint === fingerprint &&
      cache.expiresAtMs > now
    ) {
      return cache.promise;
    }
    const promise = readKimiProviderList({ timeoutMs, killEscalationMs }).then(
      (raw) => {
        // A zero exit with malformed JSON is a failed discovery, not a
        // cacheable payload: parsing here rejects the shared promise, so the
        // eviction below drops the entry and the next call respawns instead
        // of serving the broken string for the rest of the TTL.
        JSON.parse(raw);
        return raw;
      },
    );
    const entry = { fingerprint, expiresAtMs: now + cacheTtlMs, promise };
    cache = entry;
    promise.catch(() => {
      if (cache === entry) cache = undefined;
    });
    return promise;
  };

  return {
    async resolveKimiRuntimeAuth(
      options: ResolveOptions = {},
    ): Promise<KimiRuntimeAuth> {
      const home = options.home ?? homedir();
      const fallback = defaultRuntimeAuth(home);
      // Provider discovery is unavailable (no binary, timeout, bad JSON): the
      // CLI's own config.toml is the only remaining source of an API key.
      const configFallback = async (): Promise<KimiRuntimeAuth> => {
        try {
          const toml = await (options.readConfigToml?.() ??
            readFile(join(kimiHome(home), "config.toml"), "utf8").catch(() => undefined));
          const parsed = toml === undefined ? undefined : parseManagedApiKey(toml);
          if (parsed === undefined) return fallback;
          // config.toml (possibly from a separate KIMI_CODE_HOME profile) may
          // describe an API-key provider, but `fallback.credentialPath` is the
          // default OAuth credential file. If that file holds an OAuth access
          // token, readKimiUsage will send it, so the endpoint must stay the
          // default OAuth one; the API key remains only as the no-OAuth fallback.
          const usageUrl = (await hasOAuthAccessToken(fallback.credentialPath))
            ? fallback.usageUrl
            : `${parsed.baseUrl ?? DEFAULT_BASE_URL}/usages`;
          return {
            ...fallback,
            usageUrl,
            apiKey: parsed.apiKey,
          };
        } catch {
          return fallback;
        }
      };
      try {
        const raw = await (options.readProviderList?.() ?? readProviderListCached());
        const payload = typeof raw === "string" ? JSON.parse(raw) : raw;
        const providers = isRecord(payload) ? payload.providers : undefined;
        const provider = isRecord(providers)
          ? providers["managed:kimi-code"]
          : undefined;
        if (!isRecord(provider)) return await configFallback();
        const apiKey = nonEmptyString(provider.apiKey);
        const withKey = (auth: KimiRuntimeAuth): KimiRuntimeAuth =>
          apiKey === undefined ? auth : { ...auth, apiKey };
        const oauth = provider.oauth;
        if (
          !isRecord(oauth) ||
          oauth.storage !== "file" ||
          typeof oauth.key !== "string" ||
          !oauth.key.startsWith("oauth/")
        ) {
          // An API-key provider has no OAuth reference; its own base URL
          // applies. Without a key the legacy default is kept unchanged.
          if (apiKey === undefined) return fallback;
          // Same binding as the config fallback: an existing OAuth token in the
          // default credential file keeps the default OAuth usage endpoint.
          if (await hasOAuthAccessToken(fallback.credentialPath)) return withKey(fallback);
          const baseUrl = normalizeBaseUrl(provider.baseUrl) ?? DEFAULT_BASE_URL;
          return withKey({ ...fallback, usageUrl: `${baseUrl}/usages` });
        }
        const keyName = oauth.key.slice("oauth/".length);
        if (keyName.length === 0 || posix.basename(keyName) !== keyName) {
          return withKey(fallback);
        }
        const baseUrl = normalizeBaseUrl(provider.baseUrl) ?? DEFAULT_BASE_URL;
        const oauthHost = normalizeBaseUrl(oauth.oauthHost);
        return withKey({
          credentialPath: join(home, ".kimi-code", "credentials", `${keyName}.json`),
          usageUrl: `${baseUrl}/usages`,
          ...(oauthHost === undefined ? {} : { oauthHost }),
        });
      } catch {
        return await configFallback();
      }
    },
  };
}

const sharedResolver = createKimiRuntimeAuthResolver();

export async function resolveKimiRuntimeAuth(
  options: ResolveOptions = {},
): Promise<KimiRuntimeAuth> {
  return sharedResolver.resolveKimiRuntimeAuth(options);
}

// Discovery output depends on which kimi binary runs and which config it
// reads, so a change in any of these invalidates the cached payload at once
// instead of waiting out the TTL.
function discoveryFingerprint(): string {
  return JSON.stringify([
    "kimi provider list --json",
    process.env.PATH ?? "",
    process.env.HOME ?? "",
    process.env.KIMI_CODE_HOME ?? "",
  ]);
}

function defaultRuntimeAuth(home: string): KimiRuntimeAuth {
  return {
    credentialPath: join(home, ".kimi-code", "credentials", "kimi-code.json"),
    usageUrl: `${DEFAULT_BASE_URL}/usages`,
  };
}

function kimiHome(home: string): string {
  const override = process.env.KIMI_CODE_HOME;
  return override !== undefined && override.length > 0 ? override : join(home, ".kimi-code");
}

// True when the credential file readKimiUsage will consult holds an OAuth
// access token, i.e. the usage probe will authenticate with OAuth.
async function hasOAuthAccessToken(credentialPath: string): Promise<boolean> {
  const credentials = parseCredentials(await readCredentialsFile(credentialPath));
  return accessTokenOf(credentials) !== undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// Reads `api_key` / `base_url` of the managed provider `providers."managed:kimi-code"`
// only (table header, inline table or dotted keys); keys of other providers are
// never picked up. The document is read with the TOML reader shared with the
// model-config module, so quoted keys and TOML escapes in basic strings are
// decoded as TOML defines them (literal '...' strings keep backslashes), and
// text inside multi-line strings is never mistaken for a definition. A
// document that is not valid TOML yields no key.
function parseManagedApiKey(
  toml: string,
): { apiKey: string; baseUrl?: string } | undefined {
  const doc = readTomlDocument(toml);
  if (!doc.valid) return undefined;
  let apiKey: string | undefined;
  let baseUrl: string | undefined;
  for (const entry of doc.entries) {
    const { path, value } = entry;
    if (
      path.length !== 3 ||
      path[0] !== "providers" ||
      path[1] !== "managed:kimi-code" ||
      value.kind !== "string"
    ) {
      continue;
    }
    if (path[2] === "api_key") apiKey = nonEmptyString(value.value);
    else if (path[2] === "base_url") baseUrl = normalizeBaseUrl(value.value);
  }
  if (apiKey === undefined) return undefined;
  return baseUrl === undefined ? { apiKey } : { apiKey, baseUrl };
}

function normalizeBaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return value.replace(/\/+$/u, "");
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface DiscoveryProcessOptions {
  timeoutMs: number;
  killEscalationMs: number;
}

async function readKimiProviderList(
  options: DiscoveryProcessOptions,
): Promise<string> {
  const child = spawnPortableProcess({
    command: "kimi",
    args: ["provider", "list", "--json"],
    env: withoutBridgeRuntimeEnv(process.env),
    stdio: ["ignore", "pipe", "ignore"],
  });
  const stdout = child.stdout;
  if (!stdout) throw new Error("Kimi provider discovery returned no stdout.");
  stdout.setEncoding("utf8");
  return await new Promise<string>((resolve, reject) => {
    let output = "";
    let settled = false;
    let escalationTimer: ReturnType<typeof setTimeout> | undefined;

    const clearEscalation = () => {
      if (escalationTimer !== undefined) {
        clearTimeout(escalationTimer);
        escalationTimer = undefined;
      }
    };
    // SIGTERM first; a child still alive after a short grace period is
    // SIGKILLed so a stuck discovery never leaks the process. The escalation
    // timer deliberately survives settlement (it is cleanup, not part of the
    // result) and is cancelled when the child closes for any reason.
    const terminateChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      killPortableProcess(child, "SIGTERM");
      escalationTimer = setTimeout(() => {
        escalationTimer = undefined;
        if (child.exitCode === null && child.signalCode === null) {
          killPortableProcess(child, "SIGKILL");
        }
      }, options.killEscalationMs);
      escalationTimer.unref?.();
    };
    const settle = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      stdout.off("data", onData);
      complete();
    };
    const onData = (chunk: string) => {
      if (settled) return;
      if (output.length >= PROVIDER_LIST_MAX_BYTES) {
        terminateChild();
        settle(() =>
          reject(new Error("Kimi provider discovery output exceeded its limit.")),
        );
        return;
      }
      output += chunk;
    };
    const deadlineTimer = setTimeout(() => {
      terminateChild();
      settle(() => reject(new Error("Kimi provider discovery timed out.")));
    }, options.timeoutMs);
    stdout.on("data", onData);
    child.once("error", (error) => settle(() => reject(error)));
    child.once("close", (code) => {
      clearEscalation();
      settle(() => {
        if (code === 0) {
          resolve(output);
        } else {
          reject(new Error("Kimi provider discovery failed."));
        }
      });
    });
  });
}
