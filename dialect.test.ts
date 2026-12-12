import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { experimental_createDeltaAssembler as createDeltaAssembler } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writeFakeKimi } from "./fixtures/fake-kimi-bin.js";
import { kimiAcpDialect } from "./src/dialect.js";

// SDK >= 0.6.255 passes a context to the maintenance hooks. The kimi hooks do
// not read it; the values only satisfy the type.
const maintenanceContext = { command: "kimi", env: {} };

// The maintenance hooks resolve Kimi runtime auth through a spawned
// `kimi provider list --json` and read credentials under the user's home.
// These tests stay hermetic: HOME points at a temp dir with synthetic
// credentials, and the first `kimi` on PATH is a fake that answers provider
// discovery, so neither real credentials nor the real CLI is ever touched.
describe("the kimi ACP dialect maintenance hooks", () => {
  let fakeHome = "";
  let binDir = "";

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), "kimi-dialect-home-"));
    binDir = mkdtempSync(join(tmpdir(), "kimi-dialect-bin-"));
    vi.stubEnv("HOME", fakeHome);
    vi.stubEnv("PATH", binDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });

  function fakeProviderDiscovery(oauthKey: string, baseUrl: string): void {
    writeFakeKimi(
      binDir,
      `process.stdout.write(${JSON.stringify(
        JSON.stringify({
          providers: {
            "managed:kimi-code": { baseUrl, oauth: { storage: "file", key: oauthKey } },
          },
        }),
      )});\n`,
    );
  }

  function writeTempCredential(name: string, contents: unknown): void {
    const credentialDir = join(fakeHome, ".kimi-code", "credentials");
    mkdirSync(credentialDir, { recursive: true });
    writeFileSync(join(credentialDir, name), JSON.stringify(contents));
  }

  // Usage-mapping tests inject runtime auth directly: discovery is irrelevant
  // to what they verify and must never spawn a process.
  const TEST_RUNTIME_AUTH = {
    credentialPath: "unused-by-test",
    usageUrl: "https://usage-double.test/usages",
  };

  it("installs kimi through the official install script", () => {
    const plan = kimiAcpDialect.maintenance?.installer();
    expect(plan?.displayCommand).toContain("code.kimi.com/kimi-code/install");
  });

  it("reads a valid OAuth credential as authenticated", async () => {
    const { readKimiAccount } = await import("./src/kimi-account.js");
    const now = Date.now();
    const credentials = JSON.stringify({
      access_token: "token",
      refresh_token: "refresh",
      expires_at: Math.floor(now / 1000) + 3600,
    });
    expect(readKimiAccount({ credentials, configToml: undefined, now })).toEqual({
      email: null,
    });
  });

  it("treats an expired token with a refresh token as authenticated", async () => {
    const { readKimiAccount } = await import("./src/kimi-account.js");
    const now = Date.now();
    const credentials = JSON.stringify({
      access_token: "token",
      refresh_token: "refresh",
      expires_at: Math.floor(now / 1000) - 3600,
    });
    expect(readKimiAccount({ credentials, configToml: undefined, now })).toEqual({
      email: null,
    });
  });

  it("treats an expired token without a refresh token as unauthenticated", async () => {
    const { readKimiAccount } = await import("./src/kimi-account.js");
    const now = Date.now();
    const credentials = JSON.stringify({
      access_token: "token",
      expires_at: Math.floor(now / 1000) - 3600,
    });
    expect(
      readKimiAccount({ credentials, configToml: undefined, now }),
    ).toBeNull();
  });

  it("treats a configured provider api_key as authenticated", async () => {
    const { readKimiAccount } = await import("./src/kimi-account.js");
    expect(
      readKimiAccount({
        credentials: undefined,
        configToml: '[providers.custom]\napi_key = "sk-test"\n',
        now: Date.now(),
      }),
    ).toEqual({ email: null });
  });

  it("treats missing or malformed credentials as unauthenticated", async () => {
    const { readKimiAccount } = await import("./src/kimi-account.js");
    expect(
      readKimiAccount({ credentials: undefined, configToml: undefined, now: Date.now() }),
    ).toBeNull();
    expect(
      readKimiAccount({ credentials: "not json", configToml: undefined, now: Date.now() }),
    ).toBeNull();
  });

  it("reports no account email: kimi OAuth tokens carry no email claim", async () => {
    // Verified 2026-10-20: credentials/kimi-code.json is a bare OAuth token
    // set; the access token JWT claims are client_id, device_id, exp, iat,
    // iss, jti, nbf, scope, sub, token_id, type, user_id — no email.
    fakeProviderDiscovery("oauth/kimi-code", "https://api.kimi.com/coding/v1");
    writeTempCredential("kimi-code.json", {
      access_token: "token",
      refresh_token: "refresh",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    });
    await expect(kimiAcpDialect.maintenance?.readAccount(maintenanceContext)).resolves.toEqual({
      email: null,
    });
  });

  it("declares usage through the OAuth endpoint", async () => {
    fakeProviderDiscovery(
      "oauth/kimi-code-env-dialect",
      "https://usage-double.test/coding/v1",
    );
    writeTempCredential("kimi-code-env-dialect.json", { access_token: "token" });
    let fetchedUrl: string | undefined;
    vi.stubGlobal("fetch", async (url: unknown) => {
      fetchedUrl = String(url);
      return new Response(JSON.stringify({ usages: {} }), { status: 200 });
    });
    try {
      await expect(kimiAcpDialect.maintenance?.readUsage(maintenanceContext)).resolves.toEqual({
        supported: true,
        usage: {
          accountEmail: null,
          planLabel: null,
          status: "ok",
          windows: [],
        },
      });
      expect(fetchedUrl).toBe("https://usage-double.test/coding/v1/usages");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("points terminal login at `kimi login`", () => {
    expect(kimiAcpDialect.maintenance?.loginCommand).toBe("kimi login");
  });

  it("maps managed quota into bb usage windows with reset times and booster cost", async () => {
    const { readKimiUsage } = await import("./src/kimi-usage.js");
    const result = await readKimiUsage({
      credentials: JSON.stringify({ access_token: "token" }),
      runtimeAuth: TEST_RUNTIME_AUTH,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            usages: {
              limit_5h: { used_ratio: 0.5, reset_time: "2026-10-28T12:00:00Z" },
              limit_7d: { used_ratio: 0.25 },
              limit_month_total: { used_ratio: 0.1 },
              limit_month_code: { used_ratio: 0.2 },
            },
            boosterWallet: {
              balance: { type: "BOOSTER", amount: 100000, amountLeft: 50000 },
              monthlyChargeLimit: { priceInCents: 200000, currency: "USD" },
              monthlyUsed: { priceInCents: 50000, currency: "USD" },
              monthlyChargeLimitEnabled: true,
            },
          }),
          { status: 200 },
        ),
    });

    expect(result.supported).toBe(true);
    const usage = (result as { usage: { status: string; windows: unknown[] } }).usage;
    expect(usage.status).toBe("ok");
    expect(usage.windows).toHaveLength(5);
    expect(usage.windows[0]).toMatchObject({
      label: "5h limit",
      resetsAt: "2026-10-28T12:00:00Z",
      usedPercent: 50,
    });
    expect(usage.windows[4]).toMatchObject({
      cost: { limitUsdCents: 200000, usedUsdCents: 50000 },
    });
  });

  it("reports unauthenticated when there is no usable token", async () => {
    const { readKimiUsage } = await import("./src/kimi-usage.js");
    const result = await readKimiUsage({
      credentials: "{}",
      runtimeAuth: TEST_RUNTIME_AUTH,
    });
    expect(result).toEqual({ supported: true, usage: { status: "unauthenticated" } });
  });

  it("maps 401 to expired and other HTTP failures to error", async () => {
    const { readKimiUsage } = await import("./src/kimi-usage.js");
    const credentials = JSON.stringify({ access_token: "token" });
    const unauthorized = await readKimiUsage({
      credentials,
      runtimeAuth: TEST_RUNTIME_AUTH,
      fetchImpl: async () => new Response("nope", { status: 401 }),
    });
    expect(unauthorized).toEqual({ supported: true, usage: { status: "expired" } });
    const failure = await readKimiUsage({
      credentials,
      runtimeAuth: TEST_RUNTIME_AUTH,
      fetchImpl: async () => new Response("nope", { status: 500 }),
    });
    expect((failure as { usage: { status: string } }).usage.status).toBe("error");
  });

  it("maps network failures to error", async () => {
    const { readKimiUsage } = await import("./src/kimi-usage.js");
    const result = await readKimiUsage({
      credentials: JSON.stringify({ access_token: "token" }),
      runtimeAuth: TEST_RUNTIME_AUTH,
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    expect((result as { usage: { status: string; message: string } }).usage).toMatchObject({
      status: "error",
      message: "offline",
    });
  });
});

describe("the kimi ACP dialect command output normalization", () => {
  // Event shapes below are copied from the live recording of kimi acp 2.4.1
  // (BB_PROVIDER_BRIDGE_RECORD_DIR probe, 2026-10-31): a Bash call streams
  // cumulative argument-JSON snapshots as content text, then an in_progress
  // update carries rawInput with content === JSON.stringify(rawInput), and
  // only afterwards the real command output arrives (with rawOutput).
  type CommandEvent = Parameters<NonNullable<typeof kimiAcpDialect.normalizeCommandEvent>>[0];
  const normalize = (event: CommandEvent, call: CommandEvent = event) =>
    kimiAcpDialect.normalizeCommandEvent?.(event, call) ?? event;

  const argsSnapshot = (text: string, toolCallId = "0:tool_bash1") => ({
    sessionUpdate: "tool_call_update" as const,
    toolCallId,
    status: "in_progress" as const,
    content: [{ type: "content" as const, content: { type: "text" as const, text } }],
  });

  it("strips cumulative argument-JSON snapshots before rawInput arrives", () => {
    const normalized = normalize(argsSnapshot('{"command": "echo hello-probe"'));
    expect(normalized.content).toBeUndefined();
  });

  it("strips the exact argument echo on the update that carries rawInput", () => {
    const rawInput = { command: "echo hello-probe" };
    const normalized = normalize({
      ...argsSnapshot(JSON.stringify(rawInput)),
      title: "Running: echo hello-probe",
      kind: "execute",
      rawInput,
    });
    expect(normalized.content).toBeUndefined();
    expect(normalized.rawInput).toEqual(rawInput);
  });

  it("passes real output through once rawInput was seen, even without rawInput on the event", () => {
    const rawInput = { command: "echo hello-probe" };
    normalize({ ...argsSnapshot(JSON.stringify(rawInput)), rawInput });
    const output = argsSnapshot("hello-probe\n");
    expect(normalize(output)).toEqual(output);
  });

  it("keeps real JSON command output at close", () => {
    const rawInput = { command: "printf '{\"issues\":[1,2]}\\n'" };
    const completed = {
      ...argsSnapshot('{"issues":[1,2]}\n'),
      status: "completed" as const,
      rawInput,
      rawOutput: '{"issues":[1,2]}\n',
    };
    expect(normalize(completed)).toEqual(completed);
  });

  it("strips a close whose only content is the argument echo", () => {
    const rawInput = { command: "true" };
    const completed = {
      ...argsSnapshot(JSON.stringify(rawInput)),
      status: "completed" as const,
      rawInput,
    };
    expect(normalize(completed).content).toBeUndefined();
  });

  it("tracks argument echo state per tool call", () => {
    const first = { command: "echo one" };
    normalize({ ...argsSnapshot(JSON.stringify(first), "0:tool_a"), rawInput: first });
    // A different call is still in its argument-streaming phase.
    expect(normalize(argsSnapshot('{"command": "echo two', "0:tool_b")).content).toBeUndefined();
    // While the first call already passes real output through.
    const output = argsSnapshot("one\n", "0:tool_a");
    expect(normalize(output)).toEqual(output);
  });

  it("resets the echo state after a terminal update", () => {
    const rawInput = { command: "echo hello-probe" };
    const id = "0:tool_reset";
    normalize({ ...argsSnapshot(JSON.stringify(rawInput), id), rawInput });
    normalize({ ...argsSnapshot("hello-probe\n", id), status: "completed" as const, rawOutput: "hello-probe\n" });
    expect(normalize(argsSnapshot('{"command": "echo again', id)).content).toBeUndefined();
  });
});

describe("the kimi ACP dialect subagent progress normalization", () => {
  type ToolEvent = Parameters<NonNullable<typeof kimiAcpDialect.normalizeCommandEvent>>[0];
  const normalize = (event: ToolEvent, call: ToolEvent = event) =>
    (kimiAcpDialect as typeof kimiAcpDialect & {
      normalizeToolCallEvent?: (update: ToolEvent, call: ToolEvent) => ToolEvent;
    }).normalizeToolCallEvent?.(event, call) ?? event;
  const rawInput = {
    description: "Разобрать рендер штатного HUD",
    subagent_type: "explore",
    run_in_background: true,
    prompt: "Inspect the HUD renderer",
  };
  const agentUpdate = (text: string) => ({
    sessionUpdate: "tool_call_update" as const,
    toolCallId: "9:tool_agent",
    title: "Agent",
    kind: "other" as const,
    status: "in_progress" as const,
    content: [{ type: "content" as const, content: { type: "text" as const, text } }],
  });

  it("strips partial Agent argument JSON before rawInput arrives", () => {
    const event = agentUpdate(JSON.stringify(rawInput).slice(0, 100));
    expect(normalize(event).content).toBeUndefined();
  });

  it("strips the exact Agent argument echo using the merged call rawInput", () => {
    const event = agentUpdate(JSON.stringify(rawInput));
    expect(normalize(event, { ...event, rawInput }).content).toBeUndefined();
  });

  it("passes real progress after rawInput even when the update omits it", () => {
    const event = agentUpdate("Subagent finished the inspection");
    expect(normalize(event, { ...event, rawInput })).toEqual(event);
  });

  it("keeps a real JSON result when the Agent call closes", () => {
    const event = {
      ...agentUpdate('{"summary":"done"}'),
      status: "completed" as const,
      rawInput,
      rawOutput: '{"summary":"done"}',
    };
    expect(normalize(event)).toEqual(event);
  });
});

describe("the kimi ACP dialect subagent classification", () => {
  // Event shapes below are copied from the live recording of kimi acp 2.3.0
  // (/tmp probe, 2026-10-23, kimi-live.delegation.test.ts): the Agent tool
  // opens with title "Agent" and no input, then an in_progress update carries
  // the title "Launching <type> agent: <description>" and the structured
  // rawInput { prompt, description }.
  it("classifies kimi's Agent tool call as a delegation", () => {
    const classified = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call",
      toolCallId: "0:tool_1",
      title: "Agent",
      kind: "other",
      status: "pending",
    });
    expect(classified?.item).toEqual({
      type: "delegation",
      childRef: "0:tool_1",
      label: "Agent",
      background: false,
    });
  });

  it("labels the delegation from rawInput description once it streams in", () => {
    const classified = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:tool_1",
      title: "Launching coder agent: Compute 2+2",
      kind: "other",
      status: "in_progress",
      rawInput: {
        prompt: "Compute 2+2 and reply with just the number",
        description: "Compute 2+2",
      },
    });
    expect(classified?.item).toEqual({
      type: "delegation",
      childRef: "0:tool_1",
      label: "Compute 2+2",
      background: false,
    });
    expect(classified?.presentation?.detail).toBe("coder");
  });

  it("keeps background Agent launches background through the real delta assembler", () => {
    const event = {
      sessionUpdate: "tool_call" as const,
      toolCallId: "0:tool_background",
      title: "Launching explore agent: Inspect current status",
      kind: "other" as const,
      status: "pending" as const,
      rawInput: {
        description: "Inspect current status",
        prompt: "Inspect the current runtime status",
        subagent_type: "explore",
        run_in_background: true,
      },
    };
    const opened = kimiAcpDialect.classifyToolCall?.(event);
    const closed = kimiAcpDialect.classifyToolCall?.({
      ...event,
      sessionUpdate: "tool_call_update",
      status: "completed",
    });
    if (!opened || !closed) throw new Error("Expected Agent classifications");

    const threadId = "thr_background";
    const assembler = createDeltaAssembler({ providerId: "kimi-code" });
    assembler.assemble({ threadId, deltas: [{ kind: "turn.open" }] });
    const started = assembler.assemble({
      threadId,
      deltas: [{
        kind: "item.open",
        key: { providerItemId: event.toolCallId },
        item: opened.item,
        presentation: opened.presentation,
      }],
    });
    const completed = assembler.assemble({
      threadId,
      deltas: [{
        kind: "item.close",
        key: { providerItemId: event.toolCallId },
        status: "completed",
        item: closed.item,
        presentation: closed.presentation,
      }],
    });

    expect(started).toContainEqual(expect.objectContaining({
      type: "item/started",
      item: expect.objectContaining({
        type: "delegation",
        background: true,
        presentation: expect.objectContaining({
          label: { pending: "Launching subagent", completed: "Launched subagent" },
        }),
      }),
    }));
    expect(completed).toContainEqual(expect.objectContaining({
      type: "item/delegation/completed",
      scope: { kind: "thread" },
      item: expect.objectContaining({ background: true, status: "completed" }),
    }));
    expect(kimiAcpDialect.classifyToolCall?.({
      ...event,
      rawInput: { ...event.rawInput, run_in_background: false },
    })?.item).toMatchObject({ background: false });
  });

  it("keeps real background Agent launches background through the real delta assembler", () => {
    // Live wire shape captured 2026-12-05 on kimi 2.9.0 (identical prefix
    // logic in the 2.7.3 binary): the Agent call opens with title "Agent" and
    // no input, then the in_progress update carries title "Launching
    // background <type> agent: <description>" and rawInput with
    // run_in_background: true. The "background" infix in the launch title is
    // what the earlier fix missed: real background launches never matched the
    // foreground-only launch-title pattern.
    const opened = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call",
      toolCallId: "0:tool_background_wire",
      title: "Agent",
      kind: "other",
      status: "pending",
    });
    const launched = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:tool_background_wire",
      title: "Launching background coder agent: Compute 2+2",
      kind: "other",
      status: "in_progress",
      rawInput: {
        prompt: "Compute 2+2 and reply with just the number",
        description: "Compute 2+2",
        run_in_background: true,
      },
    });
    const closed = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:tool_background_wire",
      title: "Launching background coder agent: Compute 2+2",
      kind: "other",
      status: "completed",
      rawInput: {
        prompt: "Compute 2+2 and reply with just the number",
        description: "Compute 2+2",
        run_in_background: true,
      },
    });
    if (!opened || !launched || !closed) {
      throw new Error("Expected Agent classifications");
    }
    expect(opened.item).toMatchObject({ type: "delegation", background: false });
    expect(launched.item).toEqual({
      type: "delegation",
      childRef: "0:tool_background_wire",
      label: "Compute 2+2",
      background: true,
    });
    expect(launched.presentation).toMatchObject({
      label: { pending: "Launching subagent", completed: "Launched subagent" },
      detail: "coder",
    });

    const threadId = "thr_background_wire";
    const assembler = createDeltaAssembler({ providerId: "kimi-code" });
    assembler.assemble({ threadId, deltas: [{ kind: "turn.open" }] });
    assembler.assemble({
      threadId,
      deltas: [{
        kind: "item.open",
        key: { providerItemId: "0:tool_background_wire" },
        item: opened.item,
        presentation: opened.presentation,
      }],
    });
    const completed = assembler.assemble({
      threadId,
      deltas: [{
        kind: "item.close",
        key: { providerItemId: "0:tool_background_wire" },
        status: "completed",
        item: closed.item,
        presentation: closed.presentation,
      }],
    });
    expect(completed).toContainEqual(expect.objectContaining({
      type: "item/delegation/completed",
      scope: { kind: "thread" },
      item: expect.objectContaining({ background: true, status: "completed" }),
    }));
  });

  it("leaves non-Agent tools to the generic classifier", () => {
    expect(
      kimiAcpDialect.classifyToolCall?.({
        sessionUpdate: "tool_call",
        toolCallId: "0:tool_2",
        title: "Read",
        kind: "read",
        status: "pending",
      }),
    ).toBeUndefined();
    expect(
      kimiAcpDialect.classifyToolCall?.({
        sessionUpdate: "tool_call",
        toolCallId: "0:tool_3",
        title: "Agentation", // merely contains "Agent" as a substring
        kind: "other",
        status: "pending",
      }),
    ).toBeUndefined();
  });

  it("classifies kimi's AgentSwarm tool call as a workflow of its items", () => {
    const classified = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call",
      toolCallId: "0:tool_4",
      title: "AgentSwarm",
      kind: "other",
      status: "pending",
    });
    expect(classified?.item).toMatchObject({
      type: "backgroundTask",
      taskStatus: "running",
      status: "pending",
      workflow: {
        phases: [{ index: 0, title: "Swarm" }],
        agents: [],
      },
    });
  });

  it("labels the swarm workflow from its description and items", () => {
    const classified = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:tool_4",
      title: "Launching agent swarm: Compute two expressions",
      kind: "other",
      status: "in_progress",
      rawInput: {
        description: "Compute two expressions",
        prompt_template: "Compute the expression in the item: {{item}}",
        items: ["Compute 2+2", "Compute 3+3"],
      },
    });
    expect(classified?.item).toMatchObject({
      type: "backgroundTask",
      description: "Compute two expressions",
      taskStatus: "running",
      workflow: {
        agents: [
          { index: 0, label: "Compute 2+2", state: "queued" },
          { index: 1, label: "Compute 3+3", state: "queued" },
        ],
      },
    });
  });

  it("marks every swarm item done when the swarm completes", () => {
    const classified = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:tool_4",
      title: "Launching agent swarm: Compute two expressions",
      kind: "other",
      status: "completed",
      rawInput: {
        description: "Compute two expressions",
        items: ["Compute 2+2", "Compute 3+3"],
      },
    });
    expect(classified?.item).toMatchObject({
      type: "backgroundTask",
      taskStatus: "completed",
      status: "completed",
      workflow: {
        agents: [
          { index: 0, state: "done" },
          { index: 1, state: "done" },
        ],
      },
    });
  });

  it("does not confuse the Agent and AgentSwarm launch titles", () => {
    const swarm = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:tool_5",
      title: "Launching agent swarm: two tasks",
      kind: "other",
      status: "in_progress",
      rawInput: { description: "two tasks", items: ["a", "b"] },
    });
    expect(swarm?.presentation?.detail).toBe("2 tasks");
    const agent = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:tool_6",
      title: "Launching coder agent: one task",
      kind: "other",
      status: "in_progress",
      rawInput: { description: "one task" },
    });
    expect(agent?.presentation?.detail).toBe("coder");
  });
});

// #6: kimi announces Glob/Grep as ACP kind "read" with the bare tool name as
// title, then an in_progress update carries rawInput and a descriptive title
// ("Searching <pattern>" / "Searching for '<pattern>' in <path>"). kimi also
// lists the search root in `locations`, so the SDK classifies the call as a
// fileRead of that directory and the row shows the directory name instead of
// the pattern. Live-captured on kimi 2.10.0, 2026-12-12.
describe("the kimi ACP dialect Glob/Grep presentation (#6)", () => {
  it("presents a Glob call as a path search titled with its pattern", () => {
    const classified = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:call_glob",
      title: "Searching **/*.txt",
      kind: "read",
      status: "in_progress",
      locations: [{ path: "/work/project" }],
      rawInput: { pattern: "**/*.txt", path: "/work/project" },
    });
    expect(classified?.item).toEqual({
      type: "search",
      mode: "path",
      query: "**/*.txt",
      path: "/work/project",
    });
    expect(classified?.presentation).toEqual({
      label: { pending: "Finding files", completed: "Found files" },
      icon: { glyph: "FolderOpen" },
      title: "**/*.txt",
      detail: "/work/project",
    });
  });

  it("presents a Grep call as a content search titled with its pattern", () => {
    const classified = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:call_grep",
      title: "Searching for 'needle' in /work/project",
      kind: "read",
      status: "in_progress",
      locations: [{ path: "/work/project" }],
      rawInput: { pattern: "needle", path: "/work/project", glob: "*.ts" },
    });
    expect(classified?.item).toEqual({
      type: "search",
      mode: "content",
      query: "needle",
      path: "/work/project",
    });
    expect(classified?.presentation).toEqual({
      label: { pending: "Searching files", completed: "Searched files" },
      icon: { glyph: "Search" },
      title: "needle",
      detail: "*.ts in /work/project",
    });
  });

  it("keeps the Glob/Grep identity from the opening title when rawInput is present", () => {
    const glob = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:call_glob2",
      title: "Glob",
      kind: "read",
      status: "completed",
      rawInput: { pattern: "**/*.md" },
    });
    expect(glob?.item).toEqual({ type: "search", mode: "path", query: "**/*.md" });
    expect(glob?.presentation?.title).toBe("**/*.md");
    expect(glob?.presentation?.detail).toBeUndefined();
    const grep = kimiAcpDialect.classifyToolCall?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:call_grep2",
      title: "Grep",
      kind: "read",
      status: "completed",
      rawInput: { pattern: "needle" },
    });
    expect(grep?.item).toEqual({ type: "search", mode: "content", query: "needle" });
  });

  it("leaves Glob/Grep to the SDK before the arguments arrive", () => {
    expect(
      kimiAcpDialect.classifyToolCall?.({
        sessionUpdate: "tool_call",
        toolCallId: "0:call_glob3",
        title: "Glob",
        kind: "read",
        status: "pending",
      }),
    ).toBeUndefined();
  });

  it("does not reclassify Read calls", () => {
    expect(
      kimiAcpDialect.classifyToolCall?.({
        sessionUpdate: "tool_call_update",
        toolCallId: "0:call_read",
        title: "Reading /work/project/a.txt",
        kind: "read",
        status: "in_progress",
        locations: [{ path: "/work/project/a.txt" }],
        rawInput: { path: "/work/project/a.txt" },
      }),
    ).toBeUndefined();
  });
});
