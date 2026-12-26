import { closeSync, constants as fsConstants, existsSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  KimiDiscoveryUnavailableError,
  readKimiAccountFromDisk,
} from "./src/kimi-account.js";
import { readKimiUsage } from "./src/kimi-usage.js";
import {
  createKimiRuntimeAuthResolver,
  isKimiDiscoveryGuess,
  isKimiResolvedAfterConfigChange,
  isKimiUnboundFallback,
  resolveKimiRuntimeAuth,
} from "./src/kimi-runtime-auth.js";
import { writeFakeKimi } from "./fixtures/fake-kimi-bin.js";

function providerPayload(oauth: unknown, baseUrl: unknown) {
  return {
    providers: {
      "managed:kimi-code": { baseUrl, oauth },
    },
  };
}

const HOME = "/home/kimi-test";

// The config fallback reads $KIMI_CODE_HOME/config.toml when discovery fails,
// so a developer's exported KIMI_CODE_HOME must not leak into tests that
// expect no config. Tests of that override stub it explicitly.
beforeEach(() => {
  vi.stubEnv("KIMI_CODE_HOME", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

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

  it("carries the managed provider's persisted OAuth host for token refresh", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () =>
        providerPayload(
          {
            storage: "file",
            key: "oauth/kimi-code-env-scoped",
            oauthHost: "https://auth.kimi.example.test/",
          },
          "https://api.kimi.ai/coding/v1",
        ),
    });

    expect(result.oauthHost).toBe("https://auth.kimi.example.test");
  });

  it("ignores a non-http OAuth host", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () =>
        providerPayload(
          { storage: "file", key: "oauth/kimi-code", oauthHost: "file:///etc/passwd" },
          "https://api.kimi.ai/coding/v1",
        ),
    });

    expect(result.oauthHost).toBeUndefined();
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

// --- Real process-boundary doubles -----------------------------------------
// A fake `kimi` executable in a temp bin dir (PATH-stubbed) stands in for the
// provider CLI, so the spawn/timeout/kill behavior under test is the real one.

const FALLBACK = {
  credentialPath: join(HOME, ".kimi-code", "credentials", "kimi-code.json"),
  usageUrl: "https://api.kimi.com/coding/v1/usages",
};

const SCOPED_PAYLOAD = {
  providers: {
    "managed:kimi-code": {
      baseUrl: "https://api.kimi.ai/coding/v1",
      oauth: { storage: "file", key: "oauth/kimi-code-env-scoped" },
    },
  },
};

const SCOPED_RESULT = {
  credentialPath: join(HOME, ".kimi-code", "credentials", "kimi-code-env-scoped.json"),
  usageUrl: "https://api.kimi.ai/coding/v1/usages",
};

async function waitForFile(path: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      readFileSync(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`timed out waiting for file ${path}`);
}

async function waitForProcessDeath(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`process ${pid} is still alive`);
}

describe("Kimi provider discovery process bounds", () => {
  it("settles at the deadline and SIGKILLs a provider process that ignores SIGTERM", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "kimi-fake-bin-"));
    const pidFile = join(binDir, "pid");
    writeFakeKimi(
      binDir,
      `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`,
    );
    vi.stubEnv("PATH", binDir);
    try {
      const resolver = createKimiRuntimeAuthResolver({ timeoutMs: 150, killEscalationMs: 100 });
      const started = Date.now();
      const result = await resolver.resolveKimiRuntimeAuth({ home: HOME });
      expect(result).toEqual(FALLBACK);
      expect(Date.now() - started).toBeLessThan(2_000);
      await waitForFile(pidFile);
      await waitForProcessDeath(Number(readFileSync(pidFile, "utf8").trim()));
    } finally {
      vi.unstubAllEnvs();
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("ignores a valid payload that arrives only after the deadline", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "kimi-fake-bin-"));
    writeFakeKimi(
      binDir,
      `process.on("SIGTERM", () => {});
setTimeout(() => {
  process.stdout.write(${JSON.stringify(JSON.stringify(SCOPED_PAYLOAD))});
  process.exit(0);
}, 400);
`,
    );
    vi.stubEnv("PATH", binDir);
    try {
      const resolver = createKimiRuntimeAuthResolver({
        timeoutMs: 150,
        killEscalationMs: 60_000,
      });
      await expect(resolver.resolveKimiRuntimeAuth({ home: HOME })).resolves.toEqual(FALLBACK);
    } finally {
      vi.unstubAllEnvs();
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("rejects and reaps a provider process that exceeds the output limit and ignores SIGTERM", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "kimi-fake-bin-"));
    const pidFile = join(binDir, "pid");
    writeFakeKimi(
      binDir,
      `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on("SIGTERM", () => {});
const chunk = "x".repeat(1024 * 1024);
process.stdout.write(chunk);
setTimeout(() => process.stdout.write(chunk), 50);
setInterval(() => {}, 1000);
`,
    );
    vi.stubEnv("PATH", binDir);
    try {
      const resolver = createKimiRuntimeAuthResolver({ timeoutMs: 30_000, killEscalationMs: 100 });
      await expect(resolver.resolveKimiRuntimeAuth({ home: HOME })).resolves.toEqual(FALLBACK);
      await waitForFile(pidFile);
      await waitForProcessDeath(Number(readFileSync(pidFile, "utf8").trim()));
    } finally {
      vi.unstubAllEnvs();
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("falls back when the provider process exits non-zero", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "kimi-fake-bin-"));
    writeFakeKimi(binDir, "process.exit(1);\n");
    vi.stubEnv("PATH", binDir);
    try {
      const resolver = createKimiRuntimeAuthResolver({ timeoutMs: 5_000 });
      await expect(resolver.resolveKimiRuntimeAuth({ home: HOME })).resolves.toEqual(FALLBACK);
    } finally {
      vi.unstubAllEnvs();
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("falls back when the provider process cannot be spawned", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "kimi-fake-bin-"));
    // An executable whose interpreter does not exist: PATH lookup finds it,
    // execve fails, and the child emits an error instead of running.
    writeFileSync(join(binDir, "kimi"), "#!/nonexistent-kimi-interpreter\n", {
      mode: 0o755,
    });
    vi.stubEnv("PATH", binDir);
    try {
      const resolver = createKimiRuntimeAuthResolver({ timeoutMs: 5_000 });
      await expect(resolver.resolveKimiRuntimeAuth({ home: HOME })).resolves.toEqual(FALLBACK);
    } finally {
      vi.unstubAllEnvs();
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});

describe("Kimi provider discovery cache", () => {
  const countingKimi = (counterFile: string) =>
    `require("node:fs").appendFileSync(${JSON.stringify(counterFile)}, "x");
process.stdout.write(${JSON.stringify(JSON.stringify(SCOPED_PAYLOAD))});
`;

  it("spawns discovery once for concurrent and sequential resolves within the TTL", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "kimi-fake-bin-"));
    const counterFile = join(binDir, "count");
    writeFakeKimi(binDir, countingKimi(counterFile));
    vi.stubEnv("PATH", binDir);
    try {
      const resolver = createKimiRuntimeAuthResolver();
      const [first, second] = await Promise.all([
        resolver.resolveKimiRuntimeAuth({ home: HOME }),
        resolver.resolveKimiRuntimeAuth({ home: HOME }),
      ]);
      const third = await resolver.resolveKimiRuntimeAuth({ home: HOME });
      expect(first).toEqual(SCOPED_RESULT);
      expect(second).toEqual(SCOPED_RESULT);
      expect(third).toEqual(SCOPED_RESULT);
      expect(readFileSync(counterFile, "utf8")).toBe("x");
    } finally {
      vi.unstubAllEnvs();
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("expires the cached discovery after the TTL", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "kimi-fake-bin-"));
    const counterFile = join(binDir, "count");
    writeFakeKimi(binDir, countingKimi(counterFile));
    vi.stubEnv("PATH", binDir);
    try {
      const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 50 });
      await resolver.resolveKimiRuntimeAuth({ home: HOME });
      await new Promise((resolve) => setTimeout(resolve, 120));
      await resolver.resolveKimiRuntimeAuth({ home: HOME });
      expect(readFileSync(counterFile, "utf8")).toBe("xx");
    } finally {
      vi.unstubAllEnvs();
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("invalidates the cache when the discovery environment changes", async () => {
    const binDirA = mkdtempSync(join(tmpdir(), "kimi-fake-bin-a-"));
    const binDirB = mkdtempSync(join(tmpdir(), "kimi-fake-bin-b-"));
    const counterA = join(binDirA, "count");
    const counterB = join(binDirB, "count");
    writeFakeKimi(binDirA, countingKimi(counterA));
    writeFakeKimi(
      binDirB,
      `require("node:fs").appendFileSync(${JSON.stringify(counterB)}, "x");
process.stdout.write(${JSON.stringify(
        JSON.stringify({
          providers: {
            "managed:kimi-code": {
              baseUrl: "https://api.kimi.ai/coding/v1",
              oauth: { storage: "file", key: "oauth/kimi-code-env-other" },
            },
          },
        }),
      )});
`,
    );
    try {
      const resolver = createKimiRuntimeAuthResolver();
      vi.stubEnv("PATH", binDirA);
      await expect(resolver.resolveKimiRuntimeAuth({ home: HOME })).resolves.toEqual(SCOPED_RESULT);
      vi.stubEnv("PATH", binDirB);
      await expect(resolver.resolveKimiRuntimeAuth({ home: HOME })).resolves.toEqual({
        credentialPath: join(HOME, ".kimi-code", "credentials", "kimi-code-env-other.json"),
        usageUrl: "https://api.kimi.ai/coding/v1/usages",
      });
      expect(readFileSync(counterA, "utf8")).toBe("x");
      expect(readFileSync(counterB, "utf8")).toBe("x");
    } finally {
      vi.unstubAllEnvs();
      rmSync(binDirA, { recursive: true, force: true });
      rmSync(binDirB, { recursive: true, force: true });
    }
  });

  it("does not cache a failed discovery", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "kimi-fake-bin-"));
    const counterFile = join(binDir, "count");
    const markerFile = join(binDir, "works");
    writeFakeKimi(
      binDir,
      `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(counterFile)}, "x");
if (!fs.existsSync(${JSON.stringify(markerFile)})) process.exit(1);
process.stdout.write(${JSON.stringify(JSON.stringify(SCOPED_PAYLOAD))});
`,
    );
    vi.stubEnv("PATH", binDir);
    try {
      const resolver = createKimiRuntimeAuthResolver();
      await expect(resolver.resolveKimiRuntimeAuth({ home: HOME })).resolves.toEqual(FALLBACK);
      writeFileSync(markerFile, "ok");
      await expect(resolver.resolveKimiRuntimeAuth({ home: HOME })).resolves.toEqual(SCOPED_RESULT);
      expect(readFileSync(counterFile, "utf8")).toBe("xx");
    } finally {
      vi.unstubAllEnvs();
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("does not retain malformed discovery output in the cache", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "kimi-fake-bin-"));
    const counterFile = join(binDir, "count");
    const markerFile = join(binDir, "works");
    writeFakeKimi(
      binDir,
      `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(counterFile)}, "x");
if (!fs.existsSync(${JSON.stringify(markerFile)})) {
  process.stdout.write("this is not json{");
  process.exit(0);
}
process.stdout.write(${JSON.stringify(JSON.stringify(SCOPED_PAYLOAD))});
`,
    );
    vi.stubEnv("PATH", binDir);
    try {
      const resolver = createKimiRuntimeAuthResolver();
      // Concurrent callers still share the one in-flight discovery...
      const [first, second] = await Promise.all([
        resolver.resolveKimiRuntimeAuth({ home: HOME }),
        resolver.resolveKimiRuntimeAuth({ home: HOME }),
      ]);
      expect(first).toEqual(FALLBACK);
      expect(second).toEqual(FALLBACK);
      expect(readFileSync(counterFile, "utf8")).toBe("x");
      // ...but a zero exit with malformed JSON is a failed discovery: once
      // the CLI is repaired, the next read respawns instead of serving the
      // cached malformed string for the rest of the TTL.
      writeFileSync(markerFile, "ok");
      await expect(resolver.resolveKimiRuntimeAuth({ home: HOME })).resolves.toEqual(SCOPED_RESULT);
      expect(readFileSync(counterFile, "utf8")).toBe("xx");
    } finally {
      vi.unstubAllEnvs();
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});


describe("Kimi provider discovery cache follows config.toml", () => {
  // Codex review of e05ad1a (merge of #30 into #24): a rotated api_key must not
  // be served from the TTL cache of the previous discovery payload.
  it("respawns discovery within the TTL after config.toml changes", async () => {
    const home = mkdtempSync(join(tmpdir(), "kimi-cache-config-home-"));
    const binDir = mkdtempSync(join(tmpdir(), "kimi-cache-config-bin-"));
    const counterFile = join(binDir, "count");
    const configPath = join(home, ".kimi-code", "config.toml");
    mkdirSync(join(home, ".kimi-code"), { recursive: true });
    const payloadFor = (key: string) =>
      JSON.stringify(
        JSON.stringify({
          providers: {
            "managed:kimi-code": {
              baseUrl: "https://api.kimi.ai/coding/v1",
              type: "kimi",
              apiKey: key,
            },
          },
        }),
      );
    writeFakeKimi(
      binDir,
      [
        'const fs = require("node:fs");',
        "fs.appendFileSync(" + JSON.stringify(counterFile) + ', "x");',
        "const cfg = fs.readFileSync(" + JSON.stringify(configPath) + ', "utf8");',
        'const key = cfg.includes("key-b") ? "sk-kimi-test-key-b" : "sk-kimi-test-key-a";',
        'process.stdout.write(key === "sk-kimi-test-key-b" ? ' +
          payloadFor("sk-kimi-test-key-b") +
          " : " +
          payloadFor("sk-kimi-test-key-a") +
          ");",
        "",
      ].join("\n"),
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", binDir);
    try {
      writeFileSync(configPath, 'api_key = "key-a"\n');
      const resolver = createKimiRuntimeAuthResolver();
      const first = await resolver.resolveKimiRuntimeAuth({ home });
      expect(first.apiKey).toBe("sk-kimi-test-key-a");
      // Unchanged config: served from cache, no respawn.
      await expect(resolver.resolveKimiRuntimeAuth({ home })).resolves.toMatchObject({
        apiKey: "sk-kimi-test-key-a",
      });
      expect(readFileSync(counterFile, "utf8")).toBe("x");
      // Rotated key: the cached payload is stale, discovery runs again.
      writeFileSync(configPath, 'api_key = "key-b"\n');
      await expect(resolver.resolveKimiRuntimeAuth({ home })).resolves.toMatchObject({
        apiKey: "sk-kimi-test-key-b",
      });
      expect(readFileSync(counterFile, "utf8")).toBe("xx");
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});

describe("Kimi runtime auth API-key discovery", () => {
  const KEY = "sk-kimi-test-key-0001";


  // CodeRabbit review of 8badc9f: an unusable scoped OAuth file name must not
  // drop the API key's own endpoint.
  it("keeps the API key's own usage endpoint when the scoped OAuth file name is unusable", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () => ({
        providers: {
          "managed:kimi-code": {
            baseUrl: "https://api.kimi.ai/coding/v1",
            apiKey: KEY,
            oauth: { storage: "file", key: "oauth/../../secret" },
          },
        },
      }),
    });
    expect(result.apiKey).toBe(KEY);
    expect(result.credentialPath).toBe(join(HOME, ".kimi-code", "credentials", "kimi-code.json"));
    expect(result.apiKeyUsageUrl).toBe("https://api.kimi.ai/coding/v1/usages");
  });

  it("carries the managed provider's apiKey and base URL when there is no OAuth reference", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () => ({
        providers: {
          "managed:kimi-code": {
            baseUrl: "https://api.kimi.ai/coding/v1/",
            type: "kimi",
            apiKey: KEY,
          },
        },
        models: {},
      }),
    });

    expect(result).toEqual({
      credentialPath: join(HOME, ".kimi-code", "credentials", "kimi-code.json"),
      usageUrl: "https://api.kimi.ai/coding/v1/usages",
      apiKey: KEY,
      apiKeyEndpoint: true,
      apiKeyUsageUrl: "https://api.kimi.ai/coding/v1/usages",
    });
  });

  it("keeps the OAuth reference and also reports the apiKey when both exist", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () => ({
        providers: {
          "managed:kimi-code": {
            baseUrl: "https://api.kimi.com/coding/v1",
            oauth: { storage: "file", key: "oauth/kimi-code-scoped" },
            apiKey: KEY,
          },
        },
      }),
    });

    expect(result.credentialPath).toBe(
      join(HOME, ".kimi-code", "credentials", "kimi-code-scoped.json"),
    );
    expect(result.apiKey).toBe(KEY);
  });

  it("ignores an empty or non-string apiKey", async () => {
    for (const apiKey of ["", 42, null]) {
      const result = await resolveKimiRuntimeAuth({
        home: HOME,
        readProviderList: async () => ({
          providers: { "managed:kimi-code": { baseUrl: "https://api.kimi.ai/coding/v1", apiKey } },
        }),
      });
      expect(result.apiKey).toBeUndefined();
      expect(result.usageUrl).toBe("https://api.kimi.com/coding/v1/usages");
    }
  });

  it("falls back to config.toml api_key when provider discovery fails", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () => {
        throw new Error("kimi provider list failed");
      },
      readConfigToml: async () =>
        [
          'default_model = "kimi-code/kimi-for-coding"',
          '[providers."other"]',
          'api_key = "sk-other"',
          '[providers."managed:kimi-code"]',
          'type = "kimi"',
          'base_url = "https://api.kimi.ai/coding/v1"',
          'api_key = "' + KEY + '"',
        ].join("\n"),
    });

    expect(result).toEqual({
      credentialPath: join(HOME, ".kimi-code", "credentials", "kimi-code.json"),
      usageUrl: "https://api.kimi.ai/coding/v1/usages",
      apiKey: KEY,
      apiKeyEndpoint: true,
      apiKeyUsageUrl: "https://api.kimi.ai/coding/v1/usages",
    });
  });

  it("does not take an api_key from another provider section in config.toml", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () => {
        throw new Error("kimi provider list failed");
      },
      readConfigToml: async () => '[providers."other"]\napi_key = "sk-other"\n',
    });

    expect(result.apiKey).toBeUndefined();
  });
});

describe("Kimi runtime auth keeps OAuth credentials bound to their endpoint", () => {
  const KEY = "sk-kimi-test-key-0002";
  const DEFAULT_USAGE_URL = "https://api.kimi.com/coding/v1/usages";
  const API_KEY_PROVIDER = {
    providers: {
      "managed:kimi-code": {
        baseUrl: "https://api.kimi.ai/coding/v1",
        type: "kimi",
        apiKey: KEY,
      },
    },
  };
  const API_KEY_TOML = [
    '[providers."managed:kimi-code"]',
    'base_url = "https://api.kimi.ai/coding/v1"',
    'api_key = "' + KEY + '"',
  ].join("\n");
  const oauth = JSON.stringify({ access_token: "oauth-access", refresh_token: "oauth-refresh" });

  function withHome(
    credentials: string | undefined,
    run: (home: string) => Promise<void>,
  ): () => Promise<void> {
    return async () => {
      const home = mkdtempSync(join(tmpdir(), "kimi-oauth-binding-"));
      const credentialDir = join(home, ".kimi-code", "credentials");
      mkdirSync(credentialDir, { recursive: true });
      if (credentials !== undefined) {
        writeFileSync(join(credentialDir, "kimi-code.json"), credentials);
      }
      try {
        await run(home);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    };
  }

  async function withApiKeyProfile(run: () => Promise<void>): Promise<void> {
    const profile = mkdtempSync(join(tmpdir(), "kimi-api-key-profile-"));
    writeFileSync(join(profile, "config.toml"), API_KEY_TOML);
    vi.stubEnv("KIMI_CODE_HOME", profile);
    try {
      await run();
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  }

  const discoveryFails = async () => {
    throw new Error("kimi provider list failed");
  };

  it(
    "keeps the default OAuth usage URL when an API-key provider has no OAuth reference but kimi-code.json holds an OAuth token",
    withHome(oauth, async (home) => {
      const result = await resolveKimiRuntimeAuth({
        home,
        readProviderList: async () => API_KEY_PROVIDER,
      });
      expect(result).toEqual({
        credentialPath: join(home, ".kimi-code", "credentials", "kimi-code.json"),
        usageUrl: DEFAULT_USAGE_URL,
        apiKey: KEY,
        apiKeyUsageUrl: "https://api.kimi.ai/coding/v1/usages",
      });

      let fetched: { url: string; authorization: string | null } | undefined;
      await readKimiUsage({
        runtimeAuth: result,
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          fetched = {
            url: String(url),
            authorization: new Headers(init?.headers).get("authorization"),
          };
          return new Response(JSON.stringify({ usages: {} }), { status: 200 });
        }) as typeof fetch,
      });
      expect(fetched).toEqual({ url: DEFAULT_USAGE_URL, authorization: "Bearer oauth-access" });
    }),
  );

  it(
    "uses the API-key provider base URL when kimi-code.json has no OAuth access token",
    withHome(JSON.stringify({ refresh_token: "r" }), async (home) => {
      const result = await resolveKimiRuntimeAuth({
        home,
        readProviderList: async () => API_KEY_PROVIDER,
      });
      expect(result.usageUrl).toBe("https://api.kimi.ai/coding/v1/usages");
      expect(result.apiKey).toBe(KEY);
    }),
  );

  it(
    "keeps the default OAuth usage URL when a separate KIMI_CODE_HOME API-key profile is used as the config fallback",
    withHome(oauth, async (home) => {
      await withApiKeyProfile(async () => {
        const result = await resolveKimiRuntimeAuth({ home, readProviderList: discoveryFails });
        expect(result).toEqual({
          credentialPath: join(home, ".kimi-code", "credentials", "kimi-code.json"),
          usageUrl: DEFAULT_USAGE_URL,
          apiKey: KEY,
          apiKeyUsageUrl: "https://api.kimi.ai/coding/v1/usages",
        });
      });
    }),
  );

  it(
    "sends the API key to its own endpoint when the legacy OAuth token disappears after resolution",
    withHome(oauth, async (home) => {
      await withApiKeyProfile(async () => {
        const result = await resolveKimiRuntimeAuth({ home, readProviderList: discoveryFails });
        expect(result.usageUrl).toBe(DEFAULT_USAGE_URL);
        expect(result.apiKeyUsageUrl).toBe("https://api.kimi.ai/coding/v1/usages");
        rmSync(join(home, ".kimi-code", "credentials", "kimi-code.json"));
        let fetched: { url: string; authorization: string | null } | undefined;
        await readKimiUsage({
          runtimeAuth: result,
          fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
            fetched = {
              url: String(url),
              authorization: new Headers(init?.headers).get("authorization"),
            };
            return new Response(JSON.stringify({ usages: {} }), { status: 200 });
          }) as typeof fetch,
        });
        expect(fetched).toEqual({
          url: "https://api.kimi.ai/coding/v1/usages",
          authorization: "Bearer " + KEY,
        });
      });
    }),
  );

  it(
    "uses the config.toml base URL from KIMI_CODE_HOME when there is no OAuth token",
    withHome(undefined, async (home) => {
      await withApiKeyProfile(async () => {
        const result = await resolveKimiRuntimeAuth({ home, readProviderList: discoveryFails });
        expect(result.usageUrl).toBe("https://api.kimi.ai/coding/v1/usages");
        expect(result.apiKey).toBe(KEY);
      });
    }),
  );
});

describe("Kimi config.toml quoted keys", () => {
  const KEY = "sk-kimi-test-key-0003";

  it.each([
    ['"api_key"', '"base_url"'],
    ["'api_key'", "'base_url'"],
    ['"api_key"', "base_url"],
    ["api_key", "'base_url'"],
  ])("reads %s and %s of the managed provider", async (apiKeyName, baseUrlName) => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () => {
        throw new Error("kimi provider list failed");
      },
      readConfigToml: async () =>
        [
          '[providers."managed:kimi-code"]',
          baseUrlName + ' = "https://api.kimi.ai/coding/v1"',
          apiKeyName + ' = "' + KEY + '"',
        ].join("\n"),
    });
    expect(result).toEqual({
      credentialPath: join(HOME, ".kimi-code", "credentials", "kimi-code.json"),
      usageUrl: "https://api.kimi.ai/coding/v1/usages",
      apiKey: KEY,
      apiKeyEndpoint: true,
      apiKeyUsageUrl: "https://api.kimi.ai/coding/v1/usages",
    });
  });

  it("reads a single-quoted value of a quoted key", async () => {
    const result = await resolveKimiRuntimeAuth({
      home: HOME,
      readProviderList: async () => {
        throw new Error("kimi provider list failed");
      },
      readConfigToml: async () =>
        "[providers.'managed:kimi-code']\n\"api_key\" = '" + KEY + "'\n",
    });
    expect(result.apiKey).toBe(KEY);
  });
});

describe("Kimi config.toml TOML string decoding in the fallback", () => {
  const KEY = "sk-kimi-test-key-0004";
  const failing = async () => {
    throw new Error("kimi provider list failed");
  };
  const resolve = (toml: string) =>
    resolveKimiRuntimeAuth({ home: HOME, readProviderList: failing, readConfigToml: async () => toml });

  it("decodes escape sequences in a basic-string api_key", async () => {
    const result = await resolve(
      '[providers."managed:kimi-code"]\napi_key = "sk-\\u006bimi-test-key-0004"\n',
    );
    expect(result.apiKey).toBe(KEY);
  });

  it("decodes escaped quotes and backslashes in a basic-string api_key", async () => {
    const result = await resolve(
      '[providers."managed:kimi-code"]\napi_key = "a\\\\b\\"c"\n',
    );
    expect(result.apiKey).toBe('a\\b"c');
  });

  it("keeps backslashes literally in a single-quoted literal api_key", async () => {
    const result = await resolve(
      "[providers.'managed:kimi-code']\napi_key = 'sk-\\u006bimi'\n",
    );
    expect(result.apiKey).toBe("sk-\\u006bimi");
  });

  it("reads the managed key from an inline table or dotted keys", async () => {
    expect((await resolve('providers = { "managed:kimi-code" = { api_key = "' + KEY + '" } }\n')).apiKey).toBe(KEY);
    expect((await resolve('providers."managed:kimi-code".api_key = "' + KEY + '"\n')).apiKey).toBe(KEY);
  });

  it("does not pick up api_key from text inside a multi-line string", async () => {
    const result = await resolve(
      'note = """\n[providers."managed:kimi-code"]\napi_key = "sk-inside-string"\n"""\n',
    );
    expect(result.apiKey).toBeUndefined();
  });

  it("ignores a config.toml that is not valid TOML", async () => {
    const result = await resolve(
      '[providers."managed:kimi-code"]\napi_key = "' + KEY + '"\napi_key = "dup"\n',
    );
    expect(result.apiKey).toBeUndefined();
  });
});

// --- Issue #29: slow discovery must not look like a sign-out ---------------
// Hermetic: temp HOME with only the scoped credential file, fake `kimi` first
// on PATH. Usage and account checks go through the shared resolver, as
// provider/usage and provider/health do.

describe("issue #29: slow provider discovery on a scoped OAuth login", () => {
  let home = "";
  let binDir = "";

  const setup = (kimiBody: string, scopedCredential = true) => {
    home = mkdtempSync(join(tmpdir(), "kimi-issue29-home-"));
    binDir = mkdtempSync(join(tmpdir(), "kimi-issue29-bin-"));
    const credDir = join(home, ".kimi-code", "credentials");
    mkdirSync(credDir, { recursive: true });
    if (scopedCredential) {
      writeFileSync(
        join(credDir, "kimi-code-env-scoped.json"),
        JSON.stringify({ access_token: "fake-scoped-token", expires_at: 9999999999 }),
      );
    }
    writeFakeKimi(binDir, kimiBody);
    vi.stubEnv("HOME", home);
    // Pin KIMI_CODE_HOME to this temp home too, so the fixture does not depend
    // on the file-level stub and config.toml edits land where the resolver reads.
    vi.stubEnv("KIMI_CODE_HOME", join(home, ".kimi-code"));
    vi.stubEnv("PATH", binDir);
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ usages: { limit_5h: { used_ratio: 0.1 } } }), {
          status: 200,
        }),
    );
  };

  const scopedJson = JSON.stringify(JSON.stringify(SCOPED_PAYLOAD));
  const delayedScoped = (delayMs: number) =>
    `setTimeout(() => {\n  process.stdout.write(${scopedJson});\n  process.exit(0);\n}, ${delayMs});\n`;
  const scopedResult = () => ({
    credentialPath: join(home, ".kimi-code", "credentials", "kimi-code-env-scoped.json"),
    usageUrl: "https://api.kimi.ai/coding/v1/usages",
  });
  const fallback = () => ({
    credentialPath: join(home, ".kimi-code", "credentials", "kimi-code.json"),
    usageUrl: "https://api.kimi.com/coding/v1/usages",
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });

  it("reports usage ok and a signed-in account when discovery takes 5.2 s", async () => {
    setup(delayedScoped(5_200));
    await expect(readKimiUsage()).resolves.toMatchObject({ usage: { status: "ok" } });
    await expect(readKimiAccountFromDisk()).resolves.toEqual({ email: null });
  }, 20_000);

  it("stops waiting after waitMs with a guess, while discovery finishes in the background and fills the cache", async () => {
    const counterFile = join(tmpdir(), `kimi-issue29-count-${process.pid}-${Date.now()}`);
    setup(
      `require("node:fs").appendFileSync(${JSON.stringify(counterFile)}, "x");\n` +
        delayedScoped(700),
    );
    try {
      const resolver = createKimiRuntimeAuthResolver({ waitMs: 150, timeoutMs: 5_000 });
      const started = Date.now();
      const first = await resolver.resolveKimiRuntimeAuth({ home });
      expect(Date.now() - started).toBeLessThan(600);
      expect(first).toEqual(fallback());
      expect(isKimiDiscoveryGuess(first)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      // The background discovery completed: served from cache, no respawn.
      await expect(resolver.resolveKimiRuntimeAuth({ home })).resolves.toEqual(scopedResult());
      expect(readFileSync(counterFile, "utf8")).toBe("x");
    } finally {
      rmSync(counterFile, { force: true });
    }
  }, 10_000);

  it("returns a retryable usage error, and health throws (status unknown), when discovery fails and nothing is remembered", async () => {
    setup("process.exit(1);\n");
    await expect(readKimiUsage()).resolves.toMatchObject({ usage: { status: "error" } });
    await expect(readKimiAccountFromDisk()).rejects.toBeInstanceOf(KimiDiscoveryUnavailableError);
  });

  it("still reports a genuine sign-out as unauthenticated / no account", async () => {
    setup(`process.stdout.write(${JSON.stringify(JSON.stringify({ providers: {} }))});\n`, false);
    await expect(readKimiUsage()).resolves.toMatchObject({ usage: { status: "unauthenticated" } });
    await expect(readKimiAccountFromDisk()).resolves.toBeNull();
  });

  // First discovery succeeds, later ones fail; TTL 0 forces a respawn each time.
  const succeedOnceThenFail = () => {
    const marker = join(binDir, "seen");
    return (
      `const fs = require("node:fs");\nconst marker = ${JSON.stringify(marker)};\n` +
      `if (fs.existsSync(marker)) process.exit(1);\nfs.writeFileSync(marker, "1");\n` +
      `process.stdout.write(${scopedJson});\n`
    );
  };

  it("reuses the last good mapping when a later discovery fails", async () => {
    setup("");
    writeFakeKimi(binDir, succeedOnceThenFail());
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    await expect(resolver.resolveKimiRuntimeAuth({ home })).resolves.toEqual(scopedResult());
    await expect(resolver.resolveKimiRuntimeAuth({ home })).resolves.toEqual(scopedResult());
  });

  it("does not reuse a last good mapping whose credential file is gone (logout or account switch)", async () => {
    setup("");
    writeFakeKimi(binDir, succeedOnceThenFail());
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    await expect(resolver.resolveKimiRuntimeAuth({ home })).resolves.toEqual(scopedResult());
    rmSync(join(home, ".kimi-code", "credentials", "kimi-code-env-scoped.json"));
    const after = await resolver.resolveKimiRuntimeAuth({ home });
    expect(after).toEqual(fallback());
    expect(isKimiDiscoveryGuess(after)).toBe(true);
  });

  // CodeRabbit review of PR #30.
  const legacyPath = () => join(home, ".kimi-code", "credentials", "kimi-code.json");

  it("throws (health unknown) when discovery fails and the guessed legacy file exists but holds no usable credential", async () => {
    setup("process.exit(1);\n");
    writeFileSync(legacyPath(), JSON.stringify({ access_token: "stale", expires_at: 1 }));
    await expect(readKimiAccountFromDisk()).rejects.toBeInstanceOf(KimiDiscoveryUnavailableError);
  });

  it("still reports the account when discovery fails but the guessed legacy file holds a usable credential", async () => {
    setup("process.exit(1);\n");
    writeFileSync(legacyPath(), JSON.stringify({ access_token: "legacy", expires_at: 9999999999 }));
    await expect(readKimiAccountFromDisk()).resolves.toEqual({ email: null });
  });

  it("returns a retryable usage error when discovery fails and the guessed legacy file exists without an access token", async () => {
    setup("process.exit(1);\n");
    writeFileSync(legacyPath(), JSON.stringify({ refresh_token: "r" }));
    await expect(readKimiUsage()).resolves.toMatchObject({ usage: { status: "error" } });
  });

  it("reports usage from the guessed legacy file when discovery fails and that file holds a usable token", async () => {
    setup("process.exit(1);\n");
    writeFileSync(legacyPath(), JSON.stringify({ access_token: "legacy", expires_at: 9999999999 }));
    await expect(readKimiUsage()).resolves.toMatchObject({ usage: { status: "ok" } });
  });

  // CodeRabbit follow-up on PR #30: an expired guessed legacy token without a
  // refresh token is unusable for health; usage must agree and not probe it.
  it("returns a retryable usage error when discovery fails and the guessed legacy token is expired without a refresh token", async () => {
    setup("process.exit(1);\n");
    writeFileSync(legacyPath(), JSON.stringify({ access_token: "stale", expires_at: 1 }));
    await expect(readKimiUsage()).resolves.toMatchObject({
      usage: {
        status: "error",
        message: "Kimi provider discovery failed; could not determine the credential file. Retry.",
      },
    });
    await expect(readKimiAccountFromDisk()).rejects.toBeInstanceOf(KimiDiscoveryUnavailableError);
  });

  it("does not refresh an expired guessed legacy token even when it has a refresh token", async () => {
    setup("process.exit(1);\n");
    const expired = JSON.stringify({
      access_token: "legacy",
      refresh_token: "r",
      expires_at: 1,
    });
    writeFileSync(legacyPath(), expired);
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ usages: {} }), { status: 200 });
    });
    // A guessed legacy fallback is unbound and may belong to another local
    // account, so no usage read (maintenance included) refreshes it.
    const result = await readKimiUsage();
    expect(result).toMatchObject({
      usage: {
        status: "error",
        message:
          "Kimi provider discovery failed; the fallback credential is expired and is not refreshed. Retry.",
      },
    });
    expect(calls).toEqual([]);
    expect(readFileSync(legacyPath(), "utf8")).toBe(expired);
  });

  it("does not refresh an unbound legacy fallback that the usage endpoint rejects", async () => {
    setup("process.exit(1);\n");
    const stored = JSON.stringify({
      access_token: "legacy",
      refresh_token: "r",
      expires_at: 9999999999,
    });
    writeFileSync(legacyPath(), stored);
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response("{}", { status: 401 });
    });
    const result = await readKimiUsage();
    expect(result).toMatchObject({
      usage: {
        status: "error",
        message:
          "Kimi provider discovery failed; the fallback credential was rejected and is not refreshed. Retry.",
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain("/api/oauth/token");
    expect(readFileSync(legacyPath(), "utf8")).toBe(stored);
  });

  // CodeRabbit review of cf8924a: a rediscovery that succeeds without a
  // managed provider falls back to the legacy default credential file.
  it("marks the legacy fallback unbound when a rediscovery after a config change lists no managed provider", async () => {
    setup("");
    const configPath = join(home, ".kimi-code", "config.toml");
    writeFileSync(configPath, 'default_model = "a"\n');
    const marker = join(binDir, "seen");
    writeFakeKimi(
      binDir,
      `const fs = require("node:fs");\nconst marker = ${JSON.stringify(marker)};\n` +
        `if (fs.existsSync(marker)) {\n  process.stdout.write(${JSON.stringify(
          JSON.stringify({ providers: {} }),
        )});\n  process.exit(0);\n}\n` +
        `fs.writeFileSync(marker, "1");\n` +
        delayedScoped(1_500),
    );
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    const first = resolver.resolveKimiRuntimeAuth({ home });
    await new Promise((resolve) => setTimeout(resolve, 500));
    writeFileSync(configPath, 'default_model = "b"\n');
    const result = await first;
    expect(result).toEqual(fallback());
    expect(isKimiUnboundFallback(result)).toBe(true);

    const expired = JSON.stringify({
      access_token: "legacy",
      refresh_token: "r",
      expires_at: 1,
    });
    writeFileSync(legacyPath(), expired);
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ usages: {} }), { status: 200 });
    }) as typeof fetch;
    await expect(readKimiUsage({ runtimeAuth: result, fetchImpl })).resolves.toMatchObject({
      usage: { status: "error" },
    });
    expect(calls).toEqual([]);
    expect(readFileSync(legacyPath(), "utf8")).toBe(expired);
  }, 10_000);

  it("does not mark the legacy default unbound when the first discovery lists no managed provider", async () => {
    setup(`process.stdout.write(${JSON.stringify(JSON.stringify({ providers: {} }))});\n`);
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    const result = await resolver.resolveKimiRuntimeAuth({ home });
    expect(result).toEqual(fallback());
    expect(isKimiUnboundFallback(result)).toBe(false);
  });

  // CodeRabbit review of cf8924a: re-check the config signature on the
  // failure path before returning the config api_key fallback.
  it("does not return the config api_key fallback when config.toml changes while it is read", async () => {
    setup("process.exit(1);\n");
    const configPath = join(home, ".kimi-code", "config.toml");
    const toml = '[providers."managed:kimi-code"]\napi_key = "sk-old-config-key"\n';
    writeFileSync(configPath, toml);
    const result = await resolveKimiRuntimeAuth({
      home,
      readProviderList: async () => {
        throw new Error("discovery failed");
      },
      readConfigToml: async () => {
        writeFileSync(configPath, 'default_model = "changed"\n');
        return toml;
      },
    });
    expect(result.apiKey).toBeUndefined();
    expect(result).toEqual(fallback());
    expect(isKimiDiscoveryGuess(result)).toBe(true);
  });

  // CodeRabbit review of 4378910: turn gating must not refresh (rotate) an
  // unbound legacy fallback credential, which may belong to another account.
  it("does not refresh an unbound legacy fallback credential when probing for turn gating", async () => {
    setup("process.exit(1);\n");
    const expired = JSON.stringify({
      access_token: "legacy-access",
      refresh_token: "legacy-refresh",
      expires_at: 1,
    });
    writeFileSync(legacyPath(), expired);
    const auth = await resolveKimiRuntimeAuth({ home });
    expect(isKimiUnboundFallback(auth)).toBe(true);
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ usages: {} }), { status: 200 });
    }) as typeof fetch;
    const gated = await readKimiUsage({
      runtimeAuth: auth,
      fetchImpl,
      skipUnboundFallbackRefresh: true,
    });
    expect(gated).toMatchObject({ usage: { status: "error" } });
    expect(calls).toEqual([]);
    expect(readFileSync(legacyPath(), "utf8")).toBe(expired);
  });

  it("does not reuse a last good mapping after config.toml changed", async () => {
    setup("");
    const configPath = join(home, ".kimi-code", "config.toml");
    writeFileSync(configPath, 'default_model = "a"\n');
    writeFakeKimi(binDir, succeedOnceThenFail());
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    await expect(resolver.resolveKimiRuntimeAuth({ home })).resolves.toEqual(scopedResult());
    writeFileSync(configPath, 'default_model = "b"\n');
    const after = await resolver.resolveKimiRuntimeAuth({ home });
    expect(after).toEqual(fallback());
    expect(isKimiDiscoveryGuess(after)).toBe(true);
  });

  // Codex review of 446de2f: the signature must describe the config the
  // discovery process read, not the config at the moment it finished.
  it("does not remember a discovery during which config.toml changed", async () => {
    setup("");
    const configPath = join(home, ".kimi-code", "config.toml");
    writeFileSync(configPath, 'default_model = "a"\n');
    const marker = join(binDir, "seen");
    writeFakeKimi(
      binDir,
      `const fs = require("node:fs");\nconst marker = ${JSON.stringify(marker)};\n` +
        `if (fs.existsSync(marker)) process.exit(1);\nfs.writeFileSync(marker, "1");\n` +
        delayedScoped(1_500),
    );
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    const first = resolver.resolveKimiRuntimeAuth({ home });
    await new Promise((resolve) => setTimeout(resolve, 500));
    writeFileSync(configPath, 'default_model = "b"\n');
    // The payload describes config "a"; the caller does not map it. It runs
    // discovery again for config "b", which fails here, so the result is the
    // legacy guess rather than the stale scoped mapping.
    const firstResult = await first;
    expect(firstResult).toEqual(fallback());
    expect(isKimiDiscoveryGuess(firstResult)).toBe(true);
    const after = await resolver.resolveKimiRuntimeAuth({ home });
    expect(after).toEqual(fallback());
    expect(isKimiDiscoveryGuess(after)).toBe(true);
  }, 10_000);

  // Codex review of 815de86: the rediscovery shares the caller's wait budget.
  it("keeps the total discovery wait within waitMs when config.toml changed mid-discovery", async () => {
    setup("");
    const configPath = join(home, ".kimi-code", "config.toml");
    writeFileSync(configPath, 'default_model = "a"\n');
    const marker = join(binDir, "seen");
    // First discovery answers after 600 ms; later ones take 5 s.
    writeFakeKimi(
      binDir,
      'const fs = require("node:fs");\nconst marker = ' + JSON.stringify(marker) + ';\n' +
        'if (fs.existsSync(marker)) {\n' + delayedScoped(5_000) + '}\n' +
        'fs.writeFileSync(marker, "1");\n' +
        delayedScoped(600),
    );
    const resolver = createKimiRuntimeAuthResolver({ waitMs: 1_000, cacheTtlMs: 0 });
    const started = Date.now();
    const first = resolver.resolveKimiRuntimeAuth({ home });
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeFileSync(configPath, 'default_model = "b"\n');
    const result = await first;
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(1_350);
    expect(result).toEqual(fallback());
    expect(isKimiDiscoveryGuess(result)).toBe(true);
  }, 10_000);

  it("maps the fresh discovery when config.toml changed during the previous one", async () => {
    setup("");
    const configPath = join(home, ".kimi-code", "config.toml");
    writeFileSync(configPath, 'default_model = "a"\n');
    const marker = join(binDir, "seen");
    // First discovery is slow and returns the scoped mapping; later ones
    // return a different scoped credential, as a changed config could.
    writeFakeKimi(
      binDir,
      'const fs = require("node:fs");\nconst marker = ' + JSON.stringify(marker) + ';\n' +
        'if (fs.existsSync(marker)) {\n  process.stdout.write(' +
        JSON.stringify(JSON.stringify({
          providers: {
            "managed:kimi-code": {
              baseUrl: "https://api.kimi.ai/coding/v1",
              oauth: { storage: "file", key: "oauth/kimi-code-env-other" },
            },
          },
        })) +
        ');\n  process.exit(0);\n}\nfs.writeFileSync(marker, "1");\n' +
        delayedScoped(1_500),
    );
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    const first = resolver.resolveKimiRuntimeAuth({ home });
    await new Promise((resolve) => setTimeout(resolve, 500));
    writeFileSync(configPath, 'default_model = "b"\n');
    await expect(first).resolves.toEqual({
      credentialPath: join(home, ".kimi-code", "credentials", "kimi-code-env-other.json"),
      usageUrl: "https://api.kimi.ai/coding/v1/usages",
    });
  }, 10_000);

  it("reuses a last good mapping while config.toml is unchanged", async () => {
    setup("");
    writeFileSync(join(home, ".kimi-code", "config.toml"), 'default_model = "a"\n');
    writeFakeKimi(binDir, succeedOnceThenFail());
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    await expect(resolver.resolveKimiRuntimeAuth({ home })).resolves.toEqual(scopedResult());
    await expect(resolver.resolveKimiRuntimeAuth({ home })).resolves.toEqual(scopedResult());
  });
  // CodeRabbit review of b84ba20: the unbound marker of a rediscovery result
  // must survive reuse of that result from the TTL cache or from last-good.
  const emptyProviders = JSON.stringify(JSON.stringify({ providers: {} }));
  const apiKeyProvider = JSON.stringify(
    JSON.stringify({
      providers: {
        "managed:kimi-code": { baseUrl: "https://api.kimi.ai/coding/v1", apiKey: "sk-kimi-managed-test" },
      },
    }),
  );
  // First discovery is slow and scoped; the rediscovery (second spawn) returns
  // "second", and every later spawn appends to "counter" and fails.
  const rediscoveryThenFail = (second: string, counter: string) => {
    const marker = join(binDir, "seen");
    return (
      "const fs = require('node:fs');\nconst marker = " + JSON.stringify(marker) + ";\n" +
      "if (fs.existsSync(marker)) {\n" +
      "  if (fs.readFileSync(marker, 'utf8') === '1') {\n    fs.writeFileSync(marker, '2');\n" +
      "    process.stdout.write(" + second + ");\n    process.exit(0);\n  }\n" +
      "  fs.appendFileSync(" + JSON.stringify(counter) + ", 'x');\n  process.exit(1);\n}\n" +
      "fs.writeFileSync(marker, '1');\n" +
      delayedScoped(1_500)
    );
  };
  const rediscoverAfterConfigChange = async (
    resolver: ReturnType<typeof createKimiRuntimeAuthResolver>,
  ) => {
    const configPath = join(home, ".kimi-code", "config.toml");
    const first = resolver.resolveKimiRuntimeAuth({ home });
    await new Promise((resolve) => setTimeout(resolve, 500));
    writeFileSync(configPath, 'default_model = "b"\n');
    return await first;
  };
  const expiredLegacy = () =>
    JSON.stringify({ access_token: "legacy", refresh_token: "r", expires_at: 1 });
  const recordingFetch = (calls: string[], body: unknown = { usages: {} }) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(String(url) + " " + new Headers(init?.headers).get("authorization"));
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
  const configApiKey = () =>
    writeFileSync(
      join(home, ".kimi-code", "config.toml"),
      '[providers."managed:kimi-code"]\napi_key = "sk-kimi-config-test"\nbase_url = "https://api.kimi.ai/coding/v1"\n',
    );
  const okBody = { usages: { limit_5h: { used_ratio: 0.1 } } };


  // CodeRabbit review of 05a3098: a retry that joins another caller's
  // concurrent first discovery (started with rediscovery: false) must still
  // return an unbound legacy fallback.
  it("marks the legacy fallback unbound when a retry joins another caller's first discovery", async () => {
    setup("");
    const configPath = join(home, ".kimi-code", "config.toml");
    writeFileSync(configPath, 'default_model = "a"\n');
    const counter = join(binDir, "spawns");
    const readyA = join(binDir, "ready-a");
    const startedB = join(binDir, "started-b");
    const releaseA = join(binDir, "release-a");
    // Child A (the first spawn) announces readiness and stays pending until the
    // test releases it, which happens only after child B has started. Child B
    // announces its start and returns the empty provider list. Roles come from
    // the spawn order, which the markers enforce, not from timing.
    writeFakeKimi(
      binDir,
      "const fs = require('node:fs');\n" +
        "const counter = " + JSON.stringify(counter) + ";\n" +
        "const n = fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').length : 0;\n" +
        "fs.appendFileSync(counter, 'x');\n" +
        "if (n === 0) {\n" +
        "  fs.writeFileSync(" + JSON.stringify(readyA) + ", '1');\n" +
        "  const poll = setInterval(() => {\n" +
        "    if (!fs.existsSync(" + JSON.stringify(releaseA) + ")) return;\n" +
        "    clearInterval(poll);\n" +
        "    process.stdout.write(" + scopedJson + ");\n" +
        "    process.exit(0);\n" +
        "  }, 10);\n" +
        "} else if (n === 1) {\n" +
        "  fs.writeFileSync(" + JSON.stringify(startedB) + ", '1');\n" +
        "  process.stdout.write(" + emptyProviders + ");\n" +
        "  process.exit(0);\n" +
        "} else {\n" +
        "  process.exit(1);\n" +
        "}\n",
    );
    const waitForFile = async (path: string) => {
      const deadline = Date.now() + 8_000;
      while (!existsSync(path)) {
        if (Date.now() > deadline) throw new Error("marker not written: " + path);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const resolver = createKimiRuntimeAuthResolver();
    // Caller A starts discovery under config "a".
    const callerA = resolver.resolveKimiRuntimeAuth({ home });
    let callerB: Promise<unknown> | undefined;
    let a: Awaited<typeof callerA>;
    let b: Awaited<typeof callerA>;
    try {
      await waitForFile(readyA);
      // The config changes to "b", and caller B starts a first discovery under "b".
      writeFileSync(configPath, 'default_model = "b"\n');
      callerB = resolver.resolveKimiRuntimeAuth({ home });
      await waitForFile(startedB);
      // Release A: its scoped result describes config "a", so A retries and joins B.
      writeFileSync(releaseA, "1");
      [a, b] = await Promise.all([callerA, callerB as typeof callerA]);
    } finally {
      // Always release child A, even when a marker wait failed, and let both
      // calls settle before afterEach removes the fixture directories.
      writeFileSync(releaseA, "1");
      await Promise.allSettled([callerA, callerB ?? Promise.resolve()]);
    }
    // Exactly two discoveries ran: A's first one and B's one, which A's retry joined.
    expect(readFileSync(counter, "utf8")).toBe("xx");
    expect(b).toEqual(fallback());
    expect(isKimiUnboundFallback(b)).toBe(false);
    expect(a).toEqual(fallback());
    expect(isKimiUnboundFallback(a)).toBe(true);

    const expired = expiredLegacy();
    writeFileSync(legacyPath(), expired);
    const calls: string[] = [];
    await expect(
      readKimiUsage({ runtimeAuth: a, fetchImpl: recordingFetch(calls) }),
    ).resolves.toMatchObject({ usage: { status: "error" } });
    expect(calls).toEqual([]);
    expect(readFileSync(legacyPath(), "utf8")).toBe(expired);
  }, 10_000);


  // CodeRabbit review of 8badc9f: when config.toml changed during discovery,
  // the result describes the configuration after the change and may belong to
  // a successor account, so the quota gate must not refresh it or use its
  // usage. A later call that starts under the new config is not affected.

  // CodeRabbit review of 092ed50: a discovery that fails (or outlasts the
  // wait) while config.toml changed never returns a result to compare, so the
  // catch path must compare against the signature at the start of the call.
  it("marks the config API-key fallback as resolved after a config change when discovery fails", async () => {
    setup("");
    const configPath = join(home, ".kimi-code", "config.toml");
    writeFileSync(configPath, 'default_model = "a"\n');
    const started = join(binDir, "started");
    const release = join(binDir, "release");
    // The child announces that it started and fails only once the test
    // releases it, so the config change always happens while it is pending.
    writeFakeKimi(
      binDir,
      "const fs = require('node:fs');\n" +
        "fs.writeFileSync(" + JSON.stringify(started) + ", '1');\n" +
        "const poll = setInterval(() => {\n" +
        "  if (!fs.existsSync(" + JSON.stringify(release) + ")) return;\n" +
        "  clearInterval(poll);\n" +
        "  process.exit(1);\n" +
        "}, 10);\n",
    );
    const waitForFile = async (path: string) => {
      const deadline = Date.now() + 8_000;
      while (!existsSync(path)) {
        if (Date.now() > deadline) throw new Error("marker not written: " + path);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const resolver = createKimiRuntimeAuthResolver();
    const pending = resolver.resolveKimiRuntimeAuth({ home });
    let result: Awaited<typeof pending>;
    try {
      await waitForFile(started);
      writeFileSync(
        configPath,
        '[providers."managed:kimi-code"]\napi_key = "sk-kimi-successor-test"\nbase_url = "https://api.kimi.ai/coding/v1"\n',
      );
      writeFileSync(release, "1");
      result = await pending;
    } finally {
      writeFileSync(release, "1");
      await Promise.allSettled([pending]);
    }
    expect(result.apiKey).toBe("sk-kimi-successor-test");
    expect(isKimiResolvedAfterConfigChange(result)).toBe(true);

    const gateCalls: string[] = [];
    await expect(
      readKimiUsage({
        runtimeAuth: result,
        fetchImpl: recordingFetch(gateCalls),
        ignoreUnboundFallbackUsage: true,
      }),
    ).resolves.toMatchObject({ usage: { status: "error" } });
    expect(gateCalls).toEqual([]);
  }, 10_000);

  // CodeRabbit review of 02a0071: discovery fails while the old config is
  // still current, and config.toml switches to an API key while the matching
  // last-good mapping reads the legacy credential file.
  it("marks the config API-key fallback when config.toml changes while last-good is read", async () => {
    setup("");
    const configPath = join(home, ".kimi-code", "config.toml");
    writeFileSync(configPath, 'default_model = "a"\n');
    const marker = join(binDir, "seen");
    // First discovery succeeds with a managed API-key provider; later ones fail.
    writeFakeKimi(
      binDir,
      "const fs = require('node:fs');\nconst marker = " + JSON.stringify(marker) + ";\n" +
        "if (fs.existsSync(marker)) process.exit(1);\n" +
        "fs.writeFileSync(marker, '1');\n" +
        "process.stdout.write(" + apiKeyProvider + ");\n",
    );
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    const first = await resolver.resolveKimiRuntimeAuth({ home });
    expect(first.apiKey).toBe("sk-kimi-managed-test");

    // A FIFO as the legacy credential file blocks the asynchronous read that
    // the remembered API-key mapping performs, until the test opens it.
    const fifo = legacyPath();
    rmSync(fifo, { force: true });
    execFileSync("/usr/bin/mkfifo", [fifo]);
    const pending = resolver.resolveKimiRuntimeAuth({ home });
    let settled = false;
    void pending.then(
      () => (settled = true),
      () => (settled = true),
    );
    // ENXIO until a reader has opened the FIFO: the mapping is now blocked.
    const feedFifoUntilSettled = async (beforeFirstWrite?: () => void) => {
      const deadline = Date.now() + 10_000;
      let first = true;
      while (!settled) {
        if (Date.now() > deadline) throw new Error("resolve did not settle");
        let writer: number;
        try {
          writer = openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 10));
          continue;
        }
        if (first) {
          beforeFirstWrite?.();
          first = false;
        }
        writeSync(writer, JSON.stringify({ access_token: "legacy", expires_at: 9999999999 }));
        closeSync(writer);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    let result: Awaited<typeof pending>;
    try {
      // The remembered mapping blocks on its credential read; the config is
      // switched while it is blocked. The config fallback then reads the
      // legacy file again, so the FIFO is fed until the resolve settles.
      await feedFifoUntilSettled(() => {
        writeFileSync(
          configPath,
          '[providers."managed:kimi-code"]\napi_key = "sk-kimi-successor-test"\nbase_url = "https://api.kimi.ai/coding/v1"\n',
        );
      });
      result = await pending;
    } finally {
      await feedFifoUntilSettled().catch(() => undefined);
      await Promise.allSettled([pending]);
      rmSync(fifo, { force: true });
    }
    expect(result.apiKey).toBe("sk-kimi-successor-test");
    expect(isKimiResolvedAfterConfigChange(result)).toBe(true);
  }, 15_000);

  it("does not mark the config API-key fallback when config.toml is unchanged and discovery fails", async () => {
    setup("process.exit(1);\n");
    writeFileSync(
      join(home, ".kimi-code", "config.toml"),
      '[providers."managed:kimi-code"]\napi_key = "sk-kimi-config-test"\n',
    );
    const resolver = createKimiRuntimeAuthResolver();
    const result = await resolver.resolveKimiRuntimeAuth({ home });
    expect(result.apiKey).toBe("sk-kimi-config-test");
    expect(isKimiResolvedAfterConfigChange(result)).toBe(false);
  });

  it("marks a scoped rediscovery result as resolved after the config change for the quota gate", async () => {
    setup("");
    const configPath = join(home, ".kimi-code", "config.toml");
    writeFileSync(configPath, 'default_model = "a"\n');
    const marker = join(binDir, "seen");
    const other = {
      credentialPath: join(home, ".kimi-code", "credentials", "kimi-code-env-other.json"),
      usageUrl: "https://api.kimi.ai/coding/v1/usages",
    };
    writeFileSync(
      other.credentialPath,
      JSON.stringify({ access_token: "other-access", refresh_token: "other-refresh", expires_at: 1 }),
    );
    writeFakeKimi(
      binDir,
      'const fs = require("node:fs");\nconst marker = ' + JSON.stringify(marker) + ';\n' +
        'if (fs.existsSync(marker)) {\n  process.stdout.write(' +
        JSON.stringify(JSON.stringify({
          providers: {
            "managed:kimi-code": {
              baseUrl: "https://api.kimi.ai/coding/v1",
              oauth: { storage: "file", key: "oauth/kimi-code-env-other" },
            },
          },
        })) +
        ');\n  process.exit(0);\n}\nfs.writeFileSync(marker, "1");\n' +
        delayedScoped(1_500),
    );
    const resolver = createKimiRuntimeAuthResolver();
    const first = resolver.resolveKimiRuntimeAuth({ home });
    await new Promise((resolve) => setTimeout(resolve, 500));
    writeFileSync(configPath, 'default_model = "b"\n');
    const changed = await first;
    expect(changed).toEqual(other);
    expect(isKimiResolvedAfterConfigChange(changed)).toBe(true);

    const stored = readFileSync(other.credentialPath, "utf8");
    const gateCalls: string[] = [];
    await expect(
      readKimiUsage({
        runtimeAuth: changed,
        fetchImpl: recordingFetch(gateCalls),
        ignoreUnboundFallbackUsage: true,
      }),
    ).resolves.toMatchObject({ usage: { status: "error" } });
    expect(gateCalls).toEqual([]);
    expect(readFileSync(other.credentialPath, "utf8")).toBe(stored);

    // A later call under the unchanged new config reuses the cached payload
    // and is bound to the current account as before.
    const later = await resolver.resolveKimiRuntimeAuth({ home });
    expect(later).toEqual(other);
    expect(isKimiResolvedAfterConfigChange(later)).toBe(false);
  }, 10_000);

  it("keeps the unbound marker when the cached rediscovery result is reused", async () => {
    setup("");
    writeFileSync(join(home, ".kimi-code", "config.toml"), 'default_model = "a"\n');
    const counter = join(binDir, "later-spawns");
    writeFakeKimi(binDir, rediscoveryThenFail(emptyProviders, counter));
    const resolver = createKimiRuntimeAuthResolver();
    const first = await rediscoverAfterConfigChange(resolver);
    expect(first).toEqual(fallback());
    expect(isKimiUnboundFallback(first)).toBe(true);

    // Same config: served from the TTL cache and mapped on attempt 0.
    const reused = await resolver.resolveKimiRuntimeAuth({ home });
    expect(reused).toEqual(fallback());
    expect(existsSync(counter)).toBe(false);
    expect(isKimiUnboundFallback(reused)).toBe(true);

    const expired = expiredLegacy();
    writeFileSync(legacyPath(), expired);
    const calls: string[] = [];
    await expect(
      readKimiUsage({ runtimeAuth: reused, fetchImpl: recordingFetch(calls) }),
    ).resolves.toMatchObject({ usage: { status: "error" } });
    expect(calls).toEqual([]);
    expect(readFileSync(legacyPath(), "utf8")).toBe(expired);
  }, 10_000);

  it("keeps the unbound marker when the rediscovery result is reused from last-good", async () => {
    setup("");
    writeFileSync(join(home, ".kimi-code", "config.toml"), 'default_model = "a"\n');
    const counter = join(binDir, "later-spawns");
    writeFakeKimi(binDir, rediscoveryThenFail(emptyProviders, counter));
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    const first = await rediscoverAfterConfigChange(resolver);
    expect(isKimiUnboundFallback(first)).toBe(true);
    // last-good is reused only while its credential file exists.
    writeFileSync(legacyPath(), expiredLegacy());

    const reused = await resolver.resolveKimiRuntimeAuth({ home });
    expect(readFileSync(counter, "utf8")).toBe("x");
    expect(reused).toEqual(fallback());
    expect(isKimiDiscoveryGuess(reused)).toBe(false);
    expect(isKimiUnboundFallback(reused)).toBe(true);

    const expired = expiredLegacy();
    const calls: string[] = [];
    await expect(
      readKimiUsage({ runtimeAuth: reused, fetchImpl: recordingFetch(calls) }),
    ).resolves.toMatchObject({ usage: { status: "error" } });
    expect(calls).toEqual([]);
    expect(readFileSync(legacyPath(), "utf8")).toBe(expired);
  }, 10_000);

  it("does not mark a first-discovery legacy result unbound when it is reused from last-good", async () => {
    setup("");
    const marker = join(binDir, "seen");
    writeFakeKimi(
      binDir,
      "const fs = require('node:fs');\nconst marker = " + JSON.stringify(marker) + ";\n" +
        "if (fs.existsSync(marker)) process.exit(1);\nfs.writeFileSync(marker, '1');\n" +
        "process.stdout.write(" + emptyProviders + ");\n",
    );
    writeFileSync(legacyPath(), expiredLegacy());
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    const first = await resolver.resolveKimiRuntimeAuth({ home });
    expect(isKimiUnboundFallback(first)).toBe(false);
    const reused = await resolver.resolveKimiRuntimeAuth({ home });
    expect(reused).toEqual(fallback());
    expect(isKimiDiscoveryGuess(reused)).toBe(false);
    expect(isKimiUnboundFallback(reused)).toBe(false);
  });

  // Re-listed architecture finding: a rediscovery that selects a managed
  // API-key provider still maps to the legacy default file when it holds an
  // OAuth token, and that file is not known to belong to the current account.
  it("marks the legacy file unbound when a rediscovery selects a managed API-key provider", async () => {
    setup("");
    writeFileSync(join(home, ".kimi-code", "config.toml"), 'default_model = "a"\n');
    const counter = join(binDir, "later-spawns");
    writeFakeKimi(binDir, rediscoveryThenFail(apiKeyProvider, counter));
    const expired = expiredLegacy();
    writeFileSync(legacyPath(), expired);
    const resolver = createKimiRuntimeAuthResolver();
    const first = await rediscoverAfterConfigChange(resolver);
    expect(first.credentialPath).toBe(legacyPath());
    expect(first.apiKey).toBe("sk-kimi-managed-test");
    expect(isKimiUnboundFallback(first)).toBe(true);

    const reused = await resolver.resolveKimiRuntimeAuth({ home });
    expect(existsSync(counter)).toBe(false);
    expect(isKimiUnboundFallback(reused)).toBe(true);

    const calls: string[] = [];
    await readKimiUsage({ runtimeAuth: first, fetchImpl: recordingFetch(calls, okBody) });
    expect(calls.some((call) => call.includes("/api/oauth/token"))).toBe(false);
    expect(calls.some((call) => call.endsWith("Bearer legacy"))).toBe(false);
    expect(readFileSync(legacyPath(), "utf8")).toBe(expired);
  }, 10_000);

  // CodeRabbit review of b84ba20: an expired unbound fallback must not hide a
  // configured API key.
  it("uses the configured API key when the unbound config fallback's legacy token is expired", async () => {
    setup("process.exit(1);\n");
    configApiKey();
    const expired = expiredLegacy();
    writeFileSync(legacyPath(), expired);
    const auth = await resolveKimiRuntimeAuth({ home });
    expect(auth.apiKey).toBe("sk-kimi-config-test");
    expect(isKimiUnboundFallback(auth)).toBe(true);
    expect(isKimiDiscoveryGuess(auth)).toBe(false);
    const calls: string[] = [];
    await expect(
      readKimiUsage({ runtimeAuth: auth, fetchImpl: recordingFetch(calls, okBody) }),
    ).resolves.toMatchObject({ usage: { status: "ok" } });
    expect(calls).toEqual(["https://api.kimi.ai/coding/v1/usages Bearer sk-kimi-config-test"]);
    expect(readFileSync(legacyPath(), "utf8")).toBe(expired);
  });

  it("uses the configured API key when an unbound legacy token is rejected by the usage endpoint", async () => {
    setup("process.exit(1);\n");
    configApiKey();
    const stored = JSON.stringify({ access_token: "legacy", refresh_token: "r", expires_at: 9999999999 });
    writeFileSync(legacyPath(), stored);
    const auth = await resolveKimiRuntimeAuth({ home });
    expect(isKimiUnboundFallback(auth)).toBe(true);
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization");
      calls.push(String(url) + " " + authorization);
      return authorization === "Bearer legacy"
        ? new Response("{}", { status: 401 })
        : new Response(JSON.stringify(okBody), { status: 200 });
    }) as typeof fetch;
    await expect(readKimiUsage({ runtimeAuth: auth, fetchImpl })).resolves.toMatchObject({
      usage: { status: "ok" },
    });
    expect(calls).toEqual([
      "https://api.kimi.com/coding/v1/usages Bearer legacy",
      "https://api.kimi.ai/coding/v1/usages Bearer sk-kimi-config-test",
    ]);
    expect(readFileSync(legacyPath(), "utf8")).toBe(stored);
  });

  // Re-listed architecture finding: a legacy account's quota read through an
  // unbound fallback must not stop a turn.
  it("does not report unbound fallback legacy usage to the quota gate", async () => {
    setup("process.exit(1);\n");
    writeFileSync(
      legacyPath(),
      JSON.stringify({ access_token: "legacy", refresh_token: "r", expires_at: 9999999999 }),
    );
    const auth = await resolveKimiRuntimeAuth({ home });
    expect(isKimiUnboundFallback(auth)).toBe(true);
    const exhausted = { usages: { limit_7d: { used_ratio: 1, reset_time: "2999-01-01T00:00:00Z" } } };
    const plainCalls: string[] = [];
    // An informational read still reports the legacy windows.
    await expect(
      readKimiUsage({ runtimeAuth: auth, fetchImpl: recordingFetch(plainCalls, exhausted) }),
    ).resolves.toMatchObject({ usage: { status: "ok" } });
    expect(plainCalls).toHaveLength(1);

    const gateCalls: string[] = [];
    await expect(
      readKimiUsage({
        runtimeAuth: auth,
        fetchImpl: recordingFetch(gateCalls, exhausted),
        ignoreUnboundFallbackUsage: true,
      }),
    ).resolves.toMatchObject({ usage: { status: "error" } });
    expect(gateCalls).toEqual([]);
  });
});
