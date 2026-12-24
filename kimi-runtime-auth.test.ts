import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  KimiDiscoveryUnavailableError,
  readKimiAccountFromDisk,
} from "./src/kimi-account.js";
import { readKimiUsage } from "./src/kimi-usage.js";
import {
  createKimiRuntimeAuthResolver,
  isKimiDiscoveryGuess,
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
    await expect(first).resolves.toEqual(scopedResult());
    const after = await resolver.resolveKimiRuntimeAuth({ home });
    expect(after).toEqual(fallback());
    expect(isKimiDiscoveryGuess(after)).toBe(true);
  }, 10_000);

  it("reuses a last good mapping while config.toml is unchanged", async () => {
    setup("");
    writeFileSync(join(home, ".kimi-code", "config.toml"), 'default_model = "a"\n');
    writeFakeKimi(binDir, succeedOnceThenFail());
    const resolver = createKimiRuntimeAuthResolver({ cacheTtlMs: 0 });
    await expect(resolver.resolveKimiRuntimeAuth({ home })).resolves.toEqual(scopedResult());
    await expect(resolver.resolveKimiRuntimeAuth({ home })).resolves.toEqual(scopedResult());
  });
});
