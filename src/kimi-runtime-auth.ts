import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";

import {
  experimental_killPortableProcess as killPortableProcess,
  experimental_spawnPortableProcess as spawnPortableProcess,
  withoutBridgeRuntimeEnv,
} from "@get-bb/plugin-sdk/provider-bridge";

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
  return guess;
}

interface ResolveOptions {
  home?: string;
  readProviderList?: () => Promise<unknown>;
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
    | { fingerprint: string; expiresAtMs: number; promise: Promise<string> }
    | undefined;
  // Last successfully parsed discovery payload per fingerprint. Unlike the TTL
  // cache it survives expiry and failed re-discoveries, so a transient failure
  // reuses the last known mapping while PATH/HOME/KIMI_CODE_HOME still match.
  // Each remembered payload is stored with a signature of the config.toml the
  // discovery read, so it is reused only while the environment AND the
  // configuration still match (issue #29). A config change can select another
  // scoped credential or endpoint while the old credential file still exists.
  const lastGood = new Map<string, { raw: string; configSignature: string }>();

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
    // Signature of the configuration as it is when discovery starts.
    const configSignature = discoveryConfigSignature();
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
    const entry = {
      fingerprint,
      expiresAtMs: now + cacheTtlMs,
      promise,
    };
    cache = entry;
    promise.then(
      (raw) => {
        // Remember the payload only if the configuration did not change while
        // discovery ran; otherwise the payload may describe the old config
        // and must not be paired with the new one's signature.
        if (discoveryConfigSignature() === configSignature) {
          lastGood.set(fingerprint, { raw, configSignature });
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
  const waitForDiscovery = (promise: Promise<string>): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Kimi provider discovery is still running.")),
        waitMs,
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

  const mapPayload = (
    raw: unknown,
    home: string,
  ): KimiRuntimeAuth | undefined => {
    const payload = typeof raw === "string" ? JSON.parse(raw) : raw;
    const providers = isRecord(payload) ? payload.providers : undefined;
    const provider = isRecord(providers)
      ? providers["managed:kimi-code"]
      : undefined;
    if (!isRecord(provider)) return undefined;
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
    if (keyName.length === 0 || posix.basename(keyName) !== keyName) {
      return undefined;
    }
    const baseUrl = normalizeBaseUrl(provider.baseUrl) ?? DEFAULT_BASE_URL;
    const oauthHost = normalizeBaseUrl(oauth.oauthHost);
    return {
      credentialPath: join(home, ".kimi-code", "credentials", `${keyName}.json`),
      usageUrl: `${baseUrl}/usages`,
      ...(oauthHost === undefined ? {} : { oauthHost }),
    };
  };

  return {
    async resolveKimiRuntimeAuth(
      options: ResolveOptions = {},
    ): Promise<KimiRuntimeAuth> {
      const home = options.home ?? homedir();
      const fallback = defaultRuntimeAuth(home);
      try {
        const raw =
          options.readProviderList !== undefined
            ? await options.readProviderList()
            : await waitForDiscovery(readProviderListCached());
        return mapPayload(raw, home) ?? fallback;
      } catch {
        const stale =
          options.readProviderList === undefined
            ? lastGood.get(discoveryFingerprint())
            : undefined;
        if (
          stale !== undefined &&
          stale.configSignature === discoveryConfigSignature()
        ) {
          try {
            const mapped = mapPayload(stale.raw, home) ?? fallback;
            // Account switch/logout mitigation: a remembered mapping whose
            // credential file no longer exists is not reused.
            if (existsSync(mapped.credentialPath)) return mapped;
            lastGood.delete(discoveryFingerprint());
          } catch {
            // Unparseable remembered payload: fall through to the guess.
          }
        }
        return guessedRuntimeAuth(home);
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
