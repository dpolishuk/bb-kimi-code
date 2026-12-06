import { describe, expect, it } from "vitest";

import { sanitizeKimiConfigToml } from "./fixtures/kimi-config.js";

describe("sanitizeKimiConfigToml", () => {
  it("drops api_key lines while preserving provider, oauth, and model settings", () => {
    const config = [
      'default_model = "kimi-code/kimi-for-coding"',
      "",
      '[providers."managed:kimi-code"]',
      'type = "kimi"',
      'api_key = "sk-live-secret"',
      'base_url = "https://api.kimi.ai/coding/v1"',
      "",
      '[providers."managed:kimi-code".oauth]',
      'storage = "file"',
      'key = "oauth/kimi-code-env-0e4f99c69cc27850"',
      "",
      '[models."kimi-code/kimi-for-coding"]',
      'provider = "managed:kimi-code"',
      'model = "kimi-for-coding"',
    ].join("\n");

    const sanitized = sanitizeKimiConfigToml(config);

    expect(sanitized).not.toContain("sk-live-secret");
    expect(sanitized).not.toMatch(/api_key/);
    expect(sanitized).toContain('default_model = "kimi-code/kimi-for-coding"');
    expect(sanitized).toContain('[providers."managed:kimi-code"]');
    expect(sanitized).toContain('base_url = "https://api.kimi.ai/coding/v1"');
    expect(sanitized).toContain('[providers."managed:kimi-code".oauth]');
    expect(sanitized).toContain('key = "oauth/kimi-code-env-0e4f99c69cc27850"');
    expect(sanitized).toContain('model = "kimi-for-coding"');
  });

  it("drops secret-bearing keys in any casing or separator style", () => {
    const config = [
      'api_key = "a"',
      'api-key = "b"',
      'apikey = "c"',
      '"api_key" = "d"',
      'API_KEY = "e"',
      'access_token = "f"',
      'refresh_token = "g"',
      'client_secret = "h"',
      'password = "i"',
      'default_model = "kept"',
    ].join("\n");

    const sanitized = sanitizeKimiConfigToml(config);

    for (const secret of ["a", "b", "c", "d", "e", "f", "g", "h", "i"]) {
      expect(sanitized).not.toContain(`= "${secret}"`);
    }
    expect(sanitized).toContain('default_model = "kept"');
  });

  it("keeps values that merely mention secrets and lines without assignments", () => {
    const config = [
      "# api_key rotated monthly",
      '[models."kimi-code/k3"]',
      'display_name = "Weekly token limit model"',
      "max_context_size = 262144",
    ].join("\n");

    expect(sanitizeKimiConfigToml(config)).toBe(config);
  });

  it("returns an empty or secret-free config unchanged", () => {
    expect(sanitizeKimiConfigToml("")).toBe("");
    const config = 'default_model = "k3"\n';
    expect(sanitizeKimiConfigToml(config)).toBe(config);
  });
});
