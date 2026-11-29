import { homedir } from "node:os";
import { join, posix } from "node:path";

import {
  experimental_killPortableProcess as killPortableProcess,
  experimental_spawnPortableProcess as spawnPortableProcess,
  withoutBridgeRuntimeEnv,
} from "@get-bb/plugin-sdk/provider-bridge";

const DEFAULT_BASE_URL = "https://api.kimi.com/coding/v1";
const PROVIDER_LIST_TIMEOUT_MS = 5_000;
const PROVIDER_LIST_MAX_BYTES = 1_000_000;

export interface KimiRuntimeAuth {
  credentialPath: string;
  usageUrl: string;
}

interface ResolveOptions {
  home?: string;
  readProviderList?: () => Promise<unknown>;
}

export async function resolveKimiRuntimeAuth(
  options: ResolveOptions = {},
): Promise<KimiRuntimeAuth> {
  const home = options.home ?? homedir();
  const fallback = defaultRuntimeAuth(home);
  try {
    const raw = await (options.readProviderList?.() ?? readKimiProviderList());
    const payload = typeof raw === "string" ? JSON.parse(raw) : raw;
    const providers = isRecord(payload) ? payload.providers : undefined;
    const provider = isRecord(providers) ? providers["managed:kimi-code"] : undefined;
    if (!isRecord(provider)) return fallback;
    const oauth = provider.oauth;
    if (
      !isRecord(oauth) ||
      oauth.storage !== "file" ||
      typeof oauth.key !== "string" ||
      !oauth.key.startsWith("oauth/")
    ) {
      return fallback;
    }
    const keyName = oauth.key.slice("oauth/".length);
    if (keyName.length === 0 || posix.basename(keyName) !== keyName) return fallback;
    const baseUrl = normalizeBaseUrl(provider.baseUrl) ?? DEFAULT_BASE_URL;
    return {
      credentialPath: join(home, ".kimi-code", "credentials", `${keyName}.json`),
      usageUrl: `${baseUrl}/usages`,
    };
  } catch {
    return fallback;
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

async function readKimiProviderList(): Promise<string> {
  const child = spawnPortableProcess({
    command: "kimi",
    args: ["provider", "list", "--json"],
    env: withoutBridgeRuntimeEnv(process.env),
    stdio: ["ignore", "pipe", "ignore"],
  });
  const stdout = child.stdout;
  if (!stdout) throw new Error("Kimi provider discovery returned no stdout.");
  stdout.setEncoding("utf8");
  let output = "";
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killPortableProcess(child, "SIGTERM");
  }, PROVIDER_LIST_TIMEOUT_MS);
  try {
    return await new Promise<string>((resolve, reject) => {
      stdout.on("data", (chunk: string) => {
        if (output.length >= PROVIDER_LIST_MAX_BYTES) {
          killPortableProcess(child, "SIGTERM");
          reject(new Error("Kimi provider discovery output exceeded its limit."));
          return;
        }
        output += chunk;
      });
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0 && !timedOut) {
          resolve(output);
        } else {
          reject(new Error("Kimi provider discovery failed."));
        }
      });
    });
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      killPortableProcess(child, "SIGTERM");
    }
  }
}
