import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readKimiAccountFromDisk } from "./src/kimi-account.js";
import { readKimiUsage } from "./src/kimi-usage.js";
import { resolveKimiRuntimeAuth } from "./src/kimi-runtime-auth.js";

function providerPayload(oauth: unknown, baseUrl: unknown) {
  return {
    providers: {
      "managed:kimi-code": { baseUrl, oauth },
    },
  };
}

const HOME = "/home/kimi-test";

describe("Kimi runtime auth resolution", () => {
  it("resolves a scoped OAuth credential and the configured global usage URL", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () =>
        providerPayload(
          { storage: "file", key: "oauth/kimi-code-env-scoped" },
          "https://api.kimi.ai/coding/v1",
        ),
    });

    expect(result).toEqual({
      credentialPath: join(
        HOME,
        ".kimi-code",
        "credentials",
        "kimi-code-env-scoped.json",
      ),
      usageUrl: "https://api.kimi.ai/coding/v1/usages",
    });
  });

  it("parses the JSON text returned by the provider process", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () =>
        JSON.stringify(
          providerPayload(
            { storage: "file", key: "oauth/kimi-code-env-scoped" },
            "https://api.kimi.ai/coding/v1",
          ),
        ),
    });

    expect(result).toEqual({
      credentialPath: join(
        HOME,
        ".kimi-code",
        "credentials",
        "kimi-code-env-scoped.json",
      ),
      usageUrl: "https://api.kimi.ai/coding/v1/usages",
    });
  });

  it("keeps the legacy shared credential and default URL", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () =>
        providerPayload(
          { storage: "file", key: "oauth/kimi-code" },
          "https://api.kimi.com/coding/v1",
        ),
    });

    expect(result).toEqual({
      credentialPath: join(HOME, ".kimi-code", "credentials", "kimi-code.json"),
      usageUrl: "https://api.kimi.com/coding/v1/usages",
    });
  });

  it("falls back safely when provider discovery fails", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () => {
        throw new Error("kimi provider list failed");
      },
    });

    expect(result).toEqual({
      credentialPath: join(HOME, ".kimi-code", "credentials", "kimi-code.json"),
      usageUrl: "https://api.kimi.com/coding/v1/usages",
    });
  });

  it("rejects non-file and path-traversing OAuth references", async () => {
    for (const oauth of [
      { storage: "keyring", key: "oauth/kimi-code" },
      { storage: "file", key: "oauth/../../secret" },
    ]) {
      await expect(
        resolveKimiRuntimeAuth({
          home: HOME,
          readProviderList: async () => providerPayload(oauth, "https://api.kimi.ai/coding/v1"),
        }),
      ).resolves.toEqual({
        credentialPath: join(HOME, ".kimi-code", "credentials", "kimi-code.json"),
        usageUrl: "https://api.kimi.com/coding/v1/usages",
      });
    }
  });

  it("normalizes a custom base URL's trailing slash", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () =>
        providerPayload(
          { storage: "file", key: "oauth/kimi-code-env-custom" },
          "https://kimi.example.test/coding/v1/",
        ),
    });

    expect(result.usageUrl).toBe("https://kimi.example.test/coding/v1/usages");
  });
});

describe("Kimi scoped auth consumers", () => {
  it("reads account health from the selected scoped credential file", async () => {
    const home = mkdtempSync(join(tmpdir(), "kimi-scoped-account-"));
    const credentialDir = join(home, ".kimi-code", "credentials");
    mkdirSync(credentialDir, { recursive: true });
    const credentialPath = join(credentialDir, "kimi-code-env-scoped.json");
    writeFileSync(
      credentialPath,
      JSON.stringify({ access_token: "test-token", expires_at: 9999999999 }),
    );
    try {
      await expect(
        readKimiAccountFromDisk({
          runtimeAuth: { credentialPath, usageUrl: "https://unused.test/usages" },
        }),
      ).resolves.toEqual({ email: null });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses the selected credential and configured URL for usage", async () => {
    const home = mkdtempSync(join(tmpdir(), "kimi-scoped-usage-"));
    const credentialDir = join(home, ".kimi-code", "credentials");
    mkdirSync(credentialDir, { recursive: true });
    const credentialPath = join(credentialDir, "kimi-code-env-scoped.json");
    writeFileSync(credentialPath, JSON.stringify({ access_token: "test-token" }));
    const usageUrl = "https://kimi.example.test/coding/v1/usages";
    let fetchedUrl: string | undefined;
    try {
      const result = await readKimiUsage({
        runtimeAuth: { credentialPath, usageUrl },
        fetchImpl: async (url) => {
          fetchedUrl = String(url);
          return new Response(JSON.stringify({ usages: {} }), { status: 200 });
        },
      });
      expect(result).toMatchObject({ usage: { status: "ok" } });
      expect(fetchedUrl).toBe(usageUrl);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
