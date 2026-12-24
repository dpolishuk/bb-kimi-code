import { mkdtempSync, readFileSync, rmSync, lstatSync, statSync, symlinkSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  KIMI_K32_FLASH_MODEL,
  ensureKimiModelsInConfig,
  withKimiModelConfig,
} from "./src/kimi-model-config.js";

const API_KEY_CONFIG = `default_model = "kimi-code/kimi-for-coding"

[providers."managed:kimi-code"]
type = "kimi"
base_url = "https://api.kimi.com/coding/v1"
api_key = "test-not-a-key"

[models."kimi-code/kimi-for-coding"]
provider = "managed:kimi-code"
model = "kimi-for-coding"
max_context_size = 262144
capabilities = [ "thinking", "image_in", "video_in" ]
`;

const dirs: string[] = [];
function home(config?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "kimi-model-config-"));
  dirs.push(dir);
  if (config !== undefined) writeFileSync(join(dir, "config.toml"), config, { mode: 0o600 });
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ensureKimiModelsInConfig", () => {
  it("appends K3.2 Flash for an API-key config that lacks it, keeping existing content and mode", () => {
    const dir = home(API_KEY_CONFIG);
    expect(ensureKimiModelsInConfig(dir)).toBe("added");
    const text = readFileSync(join(dir, "config.toml"), "utf8");
    expect(text.startsWith(API_KEY_CONFIG)).toBe(true);
    expect(text).toContain('[models."kimi-code/k3.2-flash"]');
    expect(text).toContain('model = "k3.2-flash"');
    expect(text).toContain('display_name = "K3.2 Flash"');
    expect(statSync(join(dir, "config.toml")).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["config.toml"]);
  });

  it("is idempotent", () => {
    const dir = home(API_KEY_CONFIG);
    ensureKimiModelsInConfig(dir);
    const once = readFileSync(join(dir, "config.toml"), "utf8");
    expect(ensureKimiModelsInConfig(dir)).toBe("present");
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(once);
  });

  it("leaves an OAuth config that already defines k3.2-flash under another alias untouched", () => {
    const oauth = API_KEY_CONFIG + `
[models."kimi-code/k3.2"]
provider = "managed:kimi-code"
model = "k3.2-flash"
`;
    const dir = home(oauth);
    expect(ensureKimiModelsInConfig(dir)).toBe("present");
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(oauth);
  });

  it("does not touch configs without the managed Kimi Code provider", () => {
    const custom = `[providers.custom]
type = "openai"
api_key = "x"
`;
    const dir = home(custom);
    expect(ensureKimiModelsInConfig(dir)).toBe("skipped");
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(custom);
  });

  it("does nothing when there is no config file", () => {
    const dir = home();
    expect(ensureKimiModelsInConfig(dir)).toBe("skipped");
    expect(existsSync(join(dir, "config.toml"))).toBe(false);
  });

  it("does not append inside an open multi-line array", () => {
    const broken = API_KEY_CONFIG.replace(
      'capabilities = [ "thinking", "image_in", "video_in" ]',
      'capabilities = [\n  "thinking",\n  "image_in",\n',
    );
    const dir = home(broken);
    expect(ensureKimiModelsInConfig(dir)).toBe("skipped");
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(broken);
  });

  it("handles a config without a trailing newline", () => {
    const dir = home(API_KEY_CONFIG.trimEnd());
    expect(ensureKimiModelsInConfig(dir)).toBe("added");
    const text = readFileSync(join(dir, "config.toml"), "utf8");
    expect(text).toContain('"video_in" ]\n');
    expect(text).toContain('[models."kimi-code/k3.2-flash"]');
  });

  it("writes through a symlinked config.toml without replacing the link", () => {
    const dir = home();
    const real = join(dir, "real.toml");
    writeFileSync(real, API_KEY_CONFIG, { mode: 0o600 });
    symlinkSync(real, join(dir, "config.toml"));
    expect(ensureKimiModelsInConfig(dir)).toBe("added");
    expect(readFileSync(real, "utf8")).toContain(KIMI_K32_FLASH_MODEL.alias);
    expect(lstatSync(join(dir, "config.toml")).isSymbolicLink()).toBe(true);
  });
});

  it("leaves configs that define models outside [models.*] tables untouched (inline table, dotted keys)", () => {
    for (const extra of [
      'models = { "kimi-code/kimi-for-coding" = { provider = "managed:kimi-code", model = "kimi-for-coding" } }\n',
      'models."kimi-code/kimi-for-coding" = { provider = "managed:kimi-code", model = "kimi-for-coding" }\n',
      '[models]\n"kimi-code/kimi-for-coding" = { provider = "managed:kimi-code", model = "kimi-for-coding" }\n',
    ]) {
      const text = 'default_model = "kimi-code/kimi-for-coding"\n\n[providers."managed:kimi-code"]\ntype = "kimi"\napi_key = "test-not-a-key"\n\n' + extra;
      const dir = home(text);
      expect(ensureKimiModelsInConfig(dir), extra).toBe("skipped");
      expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(text);
    }
  });

  it("recognizes quoted TOML key segments in table headers and model properties", () => {
    for (const extra of [
      '["models"."kimi-code/k3.2-flash"]\nprovider = "managed:kimi-code"\nmodel = "k3.2-flash"\n',
      '[models."kimi-code/other"]\nprovider = "managed:kimi-code"\n"model" = "k3.2-flash"\n',
    ]) {
      const text = API_KEY_CONFIG + "\n" + extra;
      const dir = home(text);
      expect(ensureKimiModelsInConfig(dir), extra).toBe("present");
      expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(text);
    }
    const quotedProvider = API_KEY_CONFIG.replace('[providers."managed:kimi-code"]', '["providers"."managed:kimi-code"]');
    const dir = home(quotedProvider);
    expect(ensureKimiModelsInConfig(dir)).toBe("added");
  });

describe("withKimiModelConfig", () => {
  it("ensures the model before forwarding model/list and session launches", () => {
    const dir = home(API_KEY_CONFIG);
    const seen: string[] = [];
    const bridge = withKimiModelConfig({ handleLine: (line: string) => seen.push(line) }, { env: { KIMI_CODE_HOME: dir } });
    const line = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "model/list",
      params: { providerId: "kimi-code", providerOptions: { acpLaunchSpec: { displayName: "Kimi", command: "kimi", args: ["acp"], env: {} } } },
    });
    bridge.handleLine(line);
    expect(seen).toEqual([line]);
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toContain(KIMI_K32_FLASH_MODEL.alias);
  });

  it("uses KIMI_CODE_HOME from the launch spec env over the process env", () => {
    const specDir = home(API_KEY_CONFIG);
    const envDir = home(API_KEY_CONFIG);
    const bridge = withKimiModelConfig({ handleLine: (_line: string) => {} }, { env: { KIMI_CODE_HOME: envDir } });
    bridge.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: { options: { providerOptions: { acpLaunchSpec: { command: "kimi", args: ["acp"], env: { KIMI_CODE_HOME: specDir } } } } },
    }));
    expect(readFileSync(join(specDir, "config.toml"), "utf8")).toContain(KIMI_K32_FLASH_MODEL.alias);
    expect(readFileSync(join(envDir, "config.toml"), "utf8")).toBe(API_KEY_CONFIG);
  });

  it("ignores unrelated requests and never throws on bad input", () => {
    const dir = home(API_KEY_CONFIG);
    const seen: string[] = [];
    const bridge = withKimiModelConfig({ handleLine: (line: string) => seen.push(line) }, { env: { KIMI_CODE_HOME: dir } });
    bridge.handleLine("not json");
    bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} }));
    expect(seen).toHaveLength(2);
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(API_KEY_CONFIG);
  });

  it("can be disabled with BB_KIMI_MODEL_CONFIG=0", () => {
    const dir = home(API_KEY_CONFIG);
    const bridge = withKimiModelConfig({ handleLine: (_line: string) => {} }, { env: { KIMI_CODE_HOME: dir, BB_KIMI_MODEL_CONFIG: "0" } });
    bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "model/list", params: {} }));
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe(API_KEY_CONFIG);
  });
});
