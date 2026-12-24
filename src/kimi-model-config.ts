// Kimi Code CLI only writes newer managed models (K3.2 Flash) into
// config.toml when the user signs in with OAuth. With an API key the model
// list stays at what the key login wrote (typically only
// kimi-code/kimi-for-coding), so bb's model picker, which is built from the
// models kimi advertises over ACP, never offers K3.2. Kimi refuses to select a
// model that is not in config.toml, so injecting it into the advertised list
// alone would not work: the model has to be in the config kimi reads.
//
// This module appends the missing model table to the user's config.toml right
// before bb asks kimi for its models or starts a session. The change is
// additive (existing text is kept byte for byte), idempotent (skipped when the
// alias or the model id is already defined, e.g. after an OAuth login), and
// only applied to configs that use the managed Kimi Code provider. Set
// BB_KIMI_MODEL_CONFIG=0 to disable it.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface KimiManagedModel {
  alias: string;
  provider: string;
  model: string;
  displayName: string;
  maxContextSize: number;
  capabilities: string[];
  supportEfforts: string[];
  defaultEffort: string;
}

// The single place to update when Kimi ships or renames a managed model.
export const KIMI_K32_FLASH_MODEL: KimiManagedModel = {
  alias: "kimi-code/k3.2-flash",
  provider: "managed:kimi-code",
  model: "k3.2-flash",
  displayName: "K3.2 Flash",
  maxContextSize: 1048576,
  capabilities: ["thinking", "always_thinking", "image_in", "video_in", "tool_use"],
  supportEfforts: ["low", "high", "max"],
  defaultEffort: "high",
};

export const KIMI_MANAGED_MODELS: readonly KimiManagedModel[] = [KIMI_K32_FLASH_MODEL];

export type EnsureResult = "added" | "present" | "skipped";

type BridgeLike = {
  handleLine: (line: string) => void;
};

const MODEL_METHODS = new Set([
  "model/list",
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
  "turn/steer",
]);

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlArray(values: string[]): string {
  return "[" + values.map(tomlString).join(", ") + "]";
}

export function renderModelTable(model: KimiManagedModel): string {
  return [
    "[models." + tomlString(model.alias) + "]",
    "provider = " + tomlString(model.provider),
    "model = " + tomlString(model.model),
    "display_name = " + tomlString(model.displayName),
    "max_context_size = " + model.maxContextSize,
    "capabilities = " + tomlArray(model.capabilities),
    "support_efforts = " + tomlArray(model.supportEfforts),
    "default_effort = " + tomlString(model.defaultEffort),
    "",
  ].join("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
}

function definesModel(text: string, model: KimiManagedModel): boolean {
  const alias = escapeRegExp(model.alias);
  const aliasHeader = new RegExp(
    "^\\s*\\[\\s*(?:models|\"models\"|\'models\')\\s*\\.\\s*(?:\"" + alias + "\"|'" + alias + "'|" + alias + ")\\s*\\]",
    "m",
  );
  if (aliasHeader.test(text)) return true;
  const id = escapeRegExp(model.model);
  return new RegExp("^\\s*(?:model|\"model\"|\'model\')\\s*=\\s*(?:\"" + id + "\"|'" + id + "')\\s*(?:#.*)?$", "m").test(text);
}

function usesProvider(text: string, provider: string): boolean {
  const name = escapeRegExp(provider);
  return new RegExp("^\\s*\\[\\s*(?:providers|\"providers\"|\'providers\')\\s*\\.\\s*(?:\"" + name + "\"|'" + name + "')\\s*\\]", "m").test(text);
}

// Cheap structural check: balanced brackets/braces outside strings and no
// unterminated multi-line string. Not a TOML parser, but enough to avoid
// appending a table into an unfinished value.
function looksComplete(text: string): boolean {
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "#") {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl;
      continue;
    }
    if (c === '"' || c === "'") {
      const triple = text.slice(i, i + 3) === c.repeat(3);
      if (triple) {
        const end = text.indexOf(c.repeat(3), i + 3);
        if (end === -1) return false;
        i = end + 3;
        continue;
      }
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== "\n") {
        if (c === '"' && text[j] === "\\") j++;
        j++;
      }
      if (text[j] !== c) return false;
      i = j + 1;
      continue;
    }
    if (c === "[" || c === "{") depth++;
    if (c === "]" || c === "}") depth--;
    if (depth < 0) return false;
    i++;
  }
  return depth === 0;
}

function usesNonTableModelLayout(text: string): boolean {
  // Strip comments crudely per line; good enough for layout detection.
  const lines = text.split("\n").map((line) => line.replace(/#.*$/, ""));
  return lines.some((line) =>
    /^\s*(?:models|"models"|'models')\s*(?:=|\.\s*)/.test(line)
    || /^\s*\[\s*(?:models|"models"|'models')\s*\]\s*$/.test(line),
  );
}

export function ensureKimiModelsInConfig(
  kimiHome: string,
  models: readonly KimiManagedModel[] = KIMI_MANAGED_MODELS,
): EnsureResult {
  const configPath = join(kimiHome, "config.toml");
  let target: string;
  let text: string;
  let mode: number;
  try {
    if (!existsSync(configPath)) return "skipped";
    target = realpathSync(configPath);
    text = readFileSync(target, "utf8");
    mode = statSync(target).mode & 0o777;
  } catch {
    return "skipped";
  }
  const missing = models.filter((model) => usesProvider(text, model.provider) && !definesModel(text, model));
  if (missing.length === 0) {
    return models.some((model) => definesModel(text, model)) ? "present" : "skipped";
  }
  if (!looksComplete(text)) return "skipped";
  // Models declared as an inline table (`models = { ... }`), dotted keys
  // (`models."x" = ...`) or inside a plain `[models]` table cannot be extended
  // safely by appending a `[models."..."]` table (it can redefine `models`),
  // so leave such layouts untouched.
  if (missing.length > 0 && usesNonTableModelLayout(text)) return "skipped";

  const separator = text.length === 0 || text.endsWith("\n") ? "" : "\n";
  const next = text + separator + "\n" + missing.map(renderModelTable).join("\n");
  const tmp = join(dirname(target), "." + basename(target) + ".bb-kimi-" + randomBytes(4).toString("hex") + ".tmp");
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      writeSync(fd, next);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch {
    try { unlinkSync(tmp); } catch {}
    return "skipped";
  }
  return "added";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findLaunchEnv(value: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findLaunchEnv(entry);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const spec = value["acpLaunchSpec"];
  if (isRecord(spec) && isRecord(spec["env"])) return spec["env"];
  for (const entry of Object.values(value)) {
    const found = findLaunchEnv(entry);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findEnvVars(params: unknown): Record<string, unknown> | undefined {
  return isRecord(params) && isRecord(params["envVars"]) ? params["envVars"] : undefined;
}

function envString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function resolveKimiHomeForRequest(params: unknown, env: NodeJS.ProcessEnv): string {
  // The SDK merges launch spec env under request envVars (envVars win).
  const fromRequest = envString(findEnvVars(params), "KIMI_CODE_HOME")
    ?? envString(findLaunchEnv(params), "KIMI_CODE_HOME")
    ?? envString(env, "KIMI_CODE_HOME");
  if (fromRequest !== undefined) return fromRequest;
  return join(envString(env, "HOME") ?? homedir(), ".kimi-code");
}

export function withKimiModelConfig<B extends BridgeLike>(
  bridge: B,
  options: { env?: NodeJS.ProcessEnv } = {},
): B {
  const env = options.env ?? process.env;
  return {
    ...bridge,
    handleLine(line: string) {
      try {
        if (env["BB_KIMI_MODEL_CONFIG"] !== "0" && line.includes("acpLaunchSpec")) {
          const message: unknown = JSON.parse(line);
          if (isRecord(message) && typeof message["method"] === "string" && MODEL_METHODS.has(message["method"])) {
            ensureKimiModelsInConfig(resolveKimiHomeForRequest(message["params"], env));
          }
        }
      } catch {
        // Never block a request because the config could not be inspected.
      }
      bridge.handleLine(line);
    },
  } as B;
}
