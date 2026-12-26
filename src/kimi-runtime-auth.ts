import { createHash } from "node:crypto";
import { z } from "zod";
import { existsSync, readFileSync } from "node:fs";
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
// bb 0.52.0 gives host daemon commands such as provider.usage and
// provider.health COMMAND_TIMEOUT_MS = 30 s (server/dist/start-server.js,
// timeoutMs: COMMAND_TIMEOUT_MS). A caller therefore stops waiting for
// discovery after 20 s, leaving ~10 s for the usage request and a possible
// token refresh. The discovery process itself is not killed at that point: it
// keeps running up to the hard deadline below and its result lands in the
// cache, so the next refresh can use it. Cold discovery was measured at
// 13-26 s on a loaded macOS host (issue #29).
const PROVIDER_LIST_WAIT_MS = 20_000;
const PROVIDER_LIST_TIMEOUT_MS = 60_000;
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
  // Set when usageUrl is the API-key provider's endpoint, chosen because the
  // legacy default credential file held no OAuth token at resolution time. The
  // usage probe re-reads that file: if an OAuth token appeared meanwhile, it
  // sends that token to the default OAuth endpoint instead of this one.
  apiKeyEndpoint?: true;
  // The API key's own usage endpoint (<baseUrl>/usages of the managed API-key
  // provider), kept independently of whether an OAuth token is present, so the
  // key is sent there even if the OAuth token disappears after resolution.
  apiKeyUsageUrl?: string;
}

// Results resolved through the legacy default path after discovery failed and
// no matching last-good mapping existed (config api_key fallback or legacy
// guess). Their credential file is not bound to the session's account.
const unboundFallbacks = new WeakSet<KimiRuntimeAuth>();

// Results a resolve returned after it discarded a discovery result because
// config.toml changed mid-discovery. The turn or read that started the call
// may belong to the account selected before the change, while the result
// describes the configuration after it (a newly selected scoped OAuth file or
// the current config's API key). The quota gate therefore neither refreshes
// such a result nor lets its usage veto a turn.
const resolvedAfterConfigChange = new WeakSet<KimiRuntimeAuth>();

export function isKimiResolvedAfterConfigChange(auth: KimiRuntimeAuth): boolean {
  return resolvedAfterConfigChange.has(auth);
}

export function isKimiUnboundFallback(auth: KimiRuntimeAuth): boolean {
  return unboundFallbacks.has(auth);
}

// Results whose credential path is only the legacy guess made after a failed
// discovery (timeout, spawn/exit failure, malformed JSON). Consumers use this
// to avoid reporting "signed out" when the real scoped file is simply unknown.
const discoveryGuesses = new WeakSet<KimiRuntimeAuth>();

export function isKimiDiscoveryGuess(auth: KimiRuntimeAuth): boolean {
  return discoveryGuesses.has(auth);
}

function guessedRuntimeAuth(home: string): KimiRuntimeAuth {
  const guess = defaultRuntimeAuth(home);
  discoveryGuesses.add(guess);
  unboundFallbacks.add(guess);
  return guess;
}

interface ResolveOptions {
  home?: string;
  readProviderList?: () => Promise<unknown>;
  // Raw config.toml text; used only when provider discovery fails.
  readConfigToml?: () => Promise<string | undefined>;
}

export interface KimiRuntimeAuthDiscoveryOptions {
  timeoutMs?: number;
  waitMs?: number;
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
  // Never wait longer than the process itself may run.
  const waitMs = Math.min(discovery.waitMs ?? PROVIDER_LIST_WAIT_MS, timeoutMs);
  const killEscalationMs =
    discovery.killEscalationMs ?? PROVIDER_LIST_KILL_ESCALATION_MS;
  const cacheTtlMs = discovery.cacheTtlMs ?? PROVIDER_LIST_CACHE_TTL_MS;
  let cache:
    | {
        fingerprint: string;
        configSignature: string;
        expiresAtMs: number;
        promise: Promise<DiscoveryResult>;
      }
    | undefined;
  // Last successfully parsed discovery payload per fingerprint. Unlike the TTL
  // cache it survives expiry and failed re-discoveries, so a transient failure
  // reuses the last known mapping while PATH/HOME/KIMI_CODE_HOME still match.
  // Each remembered payload is stored with a signature of the config.toml the
  // discovery read, so it is reused only while the environment AND the
  // configuration still match (issue #29). A config change can select another
  // scoped credential or endpoint while the old credential file still exists.
  // `rediscovery` records that the payload came from the one rediscovery a
  // resolve runs after config.toml changed mid-discovery. Such a payload that
  // names no scoped OAuth credential maps to the legacy default file, which is
  // not known to belong to the current account, so it stays an unbound
  // fallback when the cached or remembered payload is reused later.
  const lastGood = new Map<
    string,
    { payload: DiscoveryPayload; configSignature: string; rediscovery: boolean }
  >();

  // Discovery spawns a process, so the raw payload is reused for a short TTL
  // instead of re-running `kimi provider list --json` on every turn, usage and
  // account read; concurrent callers share the in-flight process. A changed
  // binary/config environment invalidates immediately, and a failed discovery
  // is never cached, so the next call retries exactly as before the cache
  // existed. Only provider discovery is cached — usage API results never are.
  const readProviderListCached = (rediscovery: boolean): Promise<DiscoveryResult> => {
    const fingerprint = discoveryFingerprint();
    const now = Date.now();
    // Signature of the configuration as it is when discovery starts. A cached
    // payload is reused only while config.toml is unchanged too: the payload
    // carries the managed provider's apiKey, base URL and OAuth reference, and
    // a config change can rotate the key or select another provider.
    const configSignature = discoveryConfigSignature();
    if (
      cache !== undefined &&
      cache.fingerprint === fingerprint &&
      cache.configSignature === configSignature &&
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
        const payload = parseDiscoveryPayload(raw);
        return { payload, configSignature, rediscovery };
      },
    );
    const entry = {
      fingerprint,
      configSignature,
      expiresAtMs: now + cacheTtlMs,
      promise,
    };
    cache = entry;
    promise.then(
      ({ payload }) => {
        // Remember the payload only if the configuration did not change while
        // discovery ran; otherwise the payload may describe the old config
        // and must not be paired with the new one's signature.
        if (discoveryConfigSignature() === configSignature) {
          lastGood.set(fingerprint, { payload, configSignature, rediscovery });
        }
      },
      () => {
        if (cache === entry) cache = undefined;
      },
    );
    return promise;
  };

  // Callers wait at most waitMs. On expiry the shared discovery keeps running
  // in the background (bounded by the hard deadline and its SIGTERM/SIGKILL
  // cleanup) so its eventual result still fills the cache and last-good.
  const waitForDiscovery = (
    promise: Promise<DiscoveryResult>,
    timeoutMs: number = waitMs,
  ): Promise<DiscoveryResult> =>
    new Promise<DiscoveryResult>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Kimi provider discovery is still running.")),
        timeoutMs,
      );
      timer.unref?.();
      promise.then(
        (raw) => {
          clearTimeout(timer);
          resolve(raw);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });

  // Maps a discovery payload to the runtime auth, carrying the managed
  // provider's apiKey (#24). Undefined when the payload has no managed
  // provider record; the caller then consults config.toml for an api_key.
  const mapPayload = async (
    raw: unknown,
    home: string,
  ): Promise<KimiRuntimeAuth | undefined> => {
    const fallback = defaultRuntimeAuth(home);
    const provider = managedProviderOf(raw);
    if (provider === undefined) return undefined;
    const apiKey = nonEmptyString(provider.apiKey);
    const withKey = (auth: KimiRuntimeAuth): KimiRuntimeAuth =>
      apiKey === undefined ? auth : { ...auth, apiKey };
    const oauthRef = scopedOAuthReference(provider);
    // An OAuth reference whose file name is unusable names no scoped file, so
    // it is treated like a provider without an OAuth reference: a configured
    // API key keeps its own endpoint (apiKeyUsageUrl).
    if (oauthRef === undefined || oauthRef.keyName === undefined) {
      // An API-key provider has no OAuth reference; its own base URL
      // applies. Without a key the legacy default is kept unchanged.
      if (apiKey === undefined) return fallback;
      const apiKeyUsageUrl =
        (normalizeBaseUrl(provider.baseUrl) ?? DEFAULT_BASE_URL) + "/usages";
      // An existing OAuth token in the default credential file keeps the
      // default OAuth usage endpoint for that token; the key's own endpoint
      // is kept separately.
      if (await hasOAuthAccessToken(fallback.credentialPath)) {
        return { ...withKey(fallback), apiKeyUsageUrl };
      }
      return {
        ...withKey({ ...fallback, usageUrl: apiKeyUsageUrl }),
        apiKeyEndpoint: true,
        apiKeyUsageUrl,
      };
    }
    const keyName = oauthRef.keyName;
    const baseUrl = normalizeBaseUrl(provider.baseUrl) ?? DEFAULT_BASE_URL;
    const oauthHost = normalizeBaseUrl(oauthRef.oauthHost);
    return withKey({
      credentialPath: join(home, ".kimi-code", "credentials", `${keyName}.json`),
      usageUrl: `${baseUrl}/usages`,
      ...(oauthHost === undefined ? {} : { oauthHost }),
    });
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
          const apiKeyUsageUrl = (parsed.baseUrl ?? DEFAULT_BASE_URL) + "/usages";
          const usageUrl = (await hasOAuthAccessToken(fallback.credentialPath))
            ? fallback.usageUrl
            : apiKeyUsageUrl;
          return {
            ...fallback,
            usageUrl,
            apiKey: parsed.apiKey,
            apiKeyUsageUrl,
            ...(usageUrl === fallback.usageUrl ? {} : { apiKeyEndpoint: true as const }),
          };
        } catch {
          return fallback;
        }
      };
      // Set once this call has discarded a discovery result because
      // config.toml changed. A last-good mapping used by this call is then
      // judged like a rediscovery result.
      let configChangedDuringCall = false;
      // config.toml as it was when this call started. A discovery that fails
      // or outlasts the wait never returns a result to compare, so the catch
      // path compares against this signature instead.
      const signatureAtCallStart = discoveryConfigSignature();
      try {
        if (options.readProviderList !== undefined) {
          const raw = await options.readProviderList();
          const payload: DiscoveryPayload =
            typeof raw === "string" ? parseDiscoveryPayload(raw) : raw;
          return (await mapPayload(payload, home)) ?? (await configFallback());
        }
        // One wait budget per resolver call: a rediscovery after a config
        // change only gets what is left of waitMs, so the caller never waits
        // longer than the documented bound. The discovery process itself still
        // continues in the background and fills the cache.
        const waitDeadlineMs = Date.now() + waitMs;
        // Set once this call has discarded a discovery result because
        // config.toml changed. Every later result of this call, including a
        // last-good mapping, is then judged like a rediscovery result.
        for (let attempt = 0; ; attempt += 1) {
          const remainingMs = waitDeadlineMs - Date.now();
          if (attempt > 0 && remainingMs <= 0) {
            throw new Error("Kimi provider discovery wait budget exhausted.");
          }
          const result = await waitForDiscovery(
            readProviderListCached(attempt > 0),
            Math.max(remainingMs, 0),
          );
          // The payload describes the config as it was when discovery started.
          // If config.toml changed while discovery ran (or while this caller
          // waited on a shared in-flight discovery), the payload may select
          // the previous account's credential or endpoint: do not map it.
          // Discover again for the new config once; if the config changed
          // again, treat it as a failed discovery for the current config.
          if (result.configSignature === discoveryConfigSignature()) {
            const discovered = await mapPayload(result.payload, home);
            const mapped = discovered ?? (await configFallback());
            // mapPayload and configFallback read files asynchronously; re-check
            // so a config change during that await does not return a mapping
            // of the previous configuration.
            if (result.configSignature === discoveryConfigSignature()) {
              // A rediscovery runs only because config.toml changed while the
              // first discovery was pending. If it succeeds but lists no
              // managed provider, the legacy default credential file (or the
              // config api_key fallback on it) is not known to belong to the
              // account this call started for, so it is an unbound fallback.
              // The retry may join a discovery that another caller started as
              // its first attempt (rediscovery: false), so this call's own
              // retry also makes the legacy fallback unbound.
              if (
                (attempt > 0 || result.rediscovery) &&
                !namesScopedOAuthCredential(result.payload)
              ) {
                unboundFallbacks.add(mapped);
              }
              if (attempt > 0 || configChangedDuringCall) {
                resolvedAfterConfigChange.add(mapped);
              }
              return mapped;
            }
          }
          configChangedDuringCall = true;
          if (attempt >= 1) {
            throw new Error("Kimi configuration changed during provider discovery.");
          }
        }
      } catch {
        const noteConfigChange = () => {
          if (discoveryConfigSignature() !== signatureAtCallStart) {
            configChangedDuringCall = true;
          }
        };
        noteConfigChange();
        const stale =
          options.readProviderList === undefined
            ? lastGood.get(discoveryFingerprint())
            : undefined;
        if (
          stale !== undefined &&
          stale.configSignature === discoveryConfigSignature()
        ) {
          try {
            const mapped = (await mapPayload(stale.payload, home)) ?? fallback;
            // Account switch/logout mitigation: a remembered mapping whose
            // credential file no longer exists is not reused. An API-key
            // mapping does not depend on that file (#24).
            // The signature is checked again after the await above.
            noteConfigChange();
            if (
              stale.configSignature === discoveryConfigSignature() &&
              (existsSync(mapped.credentialPath) || mapped.apiKey !== undefined)
            ) {
              if (
                (stale.rediscovery || configChangedDuringCall) &&
                !namesScopedOAuthCredential(stale.payload)
              ) {
                unboundFallbacks.add(mapped);
              }
              if (configChangedDuringCall) {
                resolvedAfterConfigChange.add(mapped);
              }
              return mapped;
            }
            // Only drop it when it is stale for the current config (file gone);
            // if the config changed meanwhile it may still be valid for its own.
            if (stale.configSignature === discoveryConfigSignature()) {
              lastGood.delete(discoveryFingerprint());
            }
          } catch {
            // Unparseable remembered payload: fall through to the guess.
          }
        }
        // An API key in config.toml still authenticates usage without
        // discovery (#24), so it is not a bare guess.
        const signatureBeforeFallback = discoveryConfigSignature();
        const fromConfig = await configFallback();
        // configFallback reads config.toml and the default credential file
        // asynchronously; a config change during those reads makes its key
        // and endpoint stale, so fall back to the legacy guess instead.
        // config.toml may also have changed while the catch path itself ran
        // (for example while a remembered mapping read the credential file).
        noteConfigChange();
        if (signatureBeforeFallback !== discoveryConfigSignature()) {
          const guess = guessedRuntimeAuth(home);
          if (configChangedDuringCall) resolvedAfterConfigChange.add(guess);
          return guess;
        }
        if (fromConfig.apiKey !== undefined) {
          unboundFallbacks.add(fromConfig);
          if (configChangedDuringCall) resolvedAfterConfigChange.add(fromConfig);
          return fromConfig;
        }
        const guess = guessedRuntimeAuth(home);
        if (configChangedDuringCall) resolvedAfterConfigChange.add(guess);
        return guess;
      }
    },
  };
}

// A discovery payload together with the signature of the config.toml taken
// before that discovery started.
interface DiscoveryResult {
  // Parsed once at the discovery boundary; mapping and the unbound check
  // both read this value instead of parsing the JSON again.
  payload: DiscoveryPayload;
  configSignature: string;
  // Started by a rediscovery after config.toml changed mid-discovery.
  rediscovery: boolean;
}

// Discovery output is untrusted process output: parse it once here. Fields
// stay unknown and objects keep unknown keys, because the consumers below
// check each field themselves; a payload that is not an object (or has no
// managed provider) stays valid and maps to the legacy fallback. Malformed
// JSON still throws, which the discovery cache treats as a failed discovery.
const managedProviderSchema = z.looseObject({
  apiKey: z.unknown().optional(),
  baseUrl: z.unknown().optional(),
  oauth: z.unknown().optional(),
});
const discoveryPayloadSchema = z.union([
  z.looseObject({
    providers: z.union([
      z.looseObject({ "managed:kimi-code": z.unknown().optional() }),
      z.unknown(),
    ]).optional(),
  }),
  z.unknown(),
]);
type DiscoveryPayload = z.infer<typeof discoveryPayloadSchema>;

function parseDiscoveryPayload(raw: string): DiscoveryPayload {
  return discoveryPayloadSchema.parse(JSON.parse(raw));
}

function managedProviderOf(
  payload: DiscoveryPayload,
): z.infer<typeof managedProviderSchema> | undefined {
  const providers = isRecord(payload) ? payload.providers : undefined;
  const provider = isRecord(providers)
    ? providers["managed:kimi-code"]
    : undefined;
  if (!isRecord(provider)) return undefined;
  const parsed = managedProviderSchema.safeParse(provider);
  return parsed.success ? parsed.data : undefined;
}

// The scoped OAuth credential file name of the managed provider, or undefined
// when the provider names no usable scoped file (mapPayload then keeps the
// legacy default credential file).
function scopedOAuthReference(
  provider: Record<string, unknown>,
): { keyName: string | undefined; oauthHost: unknown } | undefined {
  const oauth = provider.oauth;
  if (
    !isRecord(oauth) ||
    oauth.storage !== "file" ||
    typeof oauth.key !== "string" ||
    !oauth.key.startsWith("oauth/")
  ) {
    return undefined;
  }
  const keyName = oauth.key.slice("oauth/".length);
  // An unusable file name keeps the legacy default credential file.
  return {
    keyName:
      keyName.length > 0 && posix.basename(keyName) === keyName
        ? keyName
        : undefined,
    oauthHost: oauth.oauthHost,
  };
}

// True when the discovery payload names a scoped OAuth credential file for the
// managed provider. Any other payload maps to the legacy default credential file.
function namesScopedOAuthCredential(payload: unknown): boolean {
  const provider = managedProviderOf(payload);
  return (
    provider !== undefined &&
    scopedOAuthReference(provider)?.keyName !== undefined
  );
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

// Content hash of the config.toml Kimi reads: KIMI_CODE_HOME, else
// <HOME>/.kimi-code. A missing file is its own signature; an unreadable file
// gets a unique one so a remembered mapping is never reused on a guess.
function discoveryConfigSignature(): string {
  const kimiHome =
    process.env.KIMI_CODE_HOME ||
    join(process.env.HOME || homedir(), ".kimi-code");
  try {
    return createHash("sha256")
      .update(readFileSync(join(kimiHome, "config.toml")))
      .digest("hex");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? "absent"
      : `unreadable:${String(Date.now())}:${Math.random()}`;
  }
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

function defaultRuntimeAuth(home: string): KimiRuntimeAuth {
  return {
    credentialPath: join(home, ".kimi-code", "credentials", "kimi-code.json"),
    usageUrl: `${DEFAULT_BASE_URL}/usages`,
  };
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
