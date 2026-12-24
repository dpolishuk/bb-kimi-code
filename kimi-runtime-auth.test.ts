import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readKimiAccountFromDisk } from "./src/kimi-account.js";
import { readKimiUsage } from "./src/kimi-usage.js";
import {
  createKimiRuntimeAuthResolver,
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

describe("Kimi runtime auth API-key discovery", () => {
  const KEY = "sk-kimi-test-key-0001";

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
