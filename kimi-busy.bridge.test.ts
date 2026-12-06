import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Real-bridge coverage for Kimi's busy rejection: a fake ACP agent
// (fixtures/fake-kimi-acp.mjs) answers session/prompt with the exact error
// shape probed on live kimi 2.7.3 —
//   { code: -32600, message: "Invalid request: another turn is already in
//     progress", data: { code: "turn.agent_busy" } }
// The tests drive the composed plugin bridge (host.ts) in-process, so the
// whole production path — launch routing, wire normalization, SDK busy retry —
// is exercised without the kimi binary or model tokens. Set
// BB_KIMI_HOST_ENTRY=./dist/host.js to run the same suite against the built
// bundle.

const HOST_ENTRY = process.env.BB_KIMI_HOST_ENTRY === "./dist/host.js"
  // @ts-expect-error The built bundle does not ship type declarations.
  ? await import("./dist/host.js")
  : await import("./host.js");

const FAKE_AGENT_PATH = fileURLToPath(
  new URL("./fixtures/fake-kimi-acp.mjs", import.meta.url),
);

const EXECUTION_OPTIONS = {
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
};

type Delta = Record<string, unknown> & { kind?: string };

let workspaceDir: string;
let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
let startedThreads: Array<{ threadId: string; providerThreadId: string }>;
let requestId: number;
let threadCounter: number;

beforeEach(async () => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-kimi-busy-"));
  harness = createBridgeJsonRpcTestHarness(HOST_ENTRY.experimental_providerBridge.handleLine);
  startedThreads = [];
  requestId = 0;
  threadCounter = 0;
  const id = nextId();
  harness.sendRequest(id, "initialize", {
    protocolVersion: 2,
    client: { name: "vitest", version: "0.0.0" },
    grammarVersions: [3, 3],
  });
  const response = await harness.waitForResponse(id);
  expect(response.error).toBeUndefined();
});

afterEach(async () => {
  for (const thread of startedThreads.splice(0)) {
    const id = nextId();
    harness.sendRequest(id, "thread/stop", {
      threadId: thread.threadId,
      providerThreadId: thread.providerThreadId,
      intent: "release",
      activeTurnId: null,
    });
    await harness.waitForResponse(id).catch(() => undefined);
  }
  harness.restore();
  rmSync(workspaceDir, { recursive: true, force: true });
});

function nextId(): number {
  requestId += 1;
  return requestId;
}

const CLIENT_REQUEST_ID_ALPHABET = "23456789abcdefghijkmnpqrstuvwxyz";

function clientRequestId(): string {
  let suffix = "";
  for (let index = 0; index < 10; index += 1) {
    suffix += CLIENT_REQUEST_ID_ALPHABET[Math.floor(Math.random() * CLIENT_REQUEST_ID_ALPHABET.length)];
  }
  return `creq_${suffix}`;
}

function deltas(threadId: string): Delta[] {
  return harness.messages
    .filter((message) => message.method === "thread/delta")
    .flatMap((message) => {
      const params = message.params as { threadId?: string; deltas?: Delta[] };
      return params.threadId === threadId ? (params.deltas ?? []) : [];
    });
}

function promptCount(logPath: string): number {
  if (!existsSync(logPath)) {
    return 0;
  }
  return readFileSync(logPath, "utf8").split("\n").filter((line) => line !== "").length;
}

async function startFakeKimiSession(env: Record<string, string>): Promise<{
  threadId: string;
  providerThreadId: string;
  options: {
    permissionMode: string;
    permissionScope: string;
    approvalReviewer: null;
    permissionEscalation: null;
    providerOptions: {
      acpDialect: string;
      acpLaunchSpec: {
        displayName: string;
        command: string;
        args: string[];
        env: Record<string, string>;
      };
    };
  };
}> {
  threadCounter += 1;
  const threadId = `thr_busy_${process.pid}_${threadCounter}`;
  const options = {
    ...EXECUTION_OPTIONS,
    providerOptions: {
      acpDialect: "kimi",
      acpLaunchSpec: {
        displayName: "Fake Kimi",
        command: process.execPath,
        args: [FAKE_AGENT_PATH],
        env,
      },
    },
  };
  const id = nextId();
  harness.sendRequest(id, "thread/start", {
    threadId,
    cwd: workspaceDir,
    options,
    instructionMode: "append",
  });
  const response = await harness.waitForResponse(id);
  expect(response.error).toBeUndefined();
  const providerThreadId = (response.result as { providerThreadId: string }).providerThreadId;
  const thread = { threadId, providerThreadId };
  startedThreads.push(thread);
  return { ...thread, options };
}

async function waitForTurnSettlement(threadId: string): Promise<Delta[]> {
  await vi.waitFor(
    () => {
      const settled = deltas(threadId).filter(
        (delta) => delta.kind === "turn.boundary" || delta.kind === "provider.error",
      );
      expect(settled.length).toBeGreaterThan(0);
    },
    { timeout: 25_000, interval: 100 },
  );
  return deltas(threadId);
}

it("waits out an explicit busy rejection and completes the turn without duplicating input", async () => {
  const promptLog = join(workspaceDir, "prompts.log");
  const session = await startFakeKimiSession({
    FAKE_KIMI_MODE: "busy-then-ok",
    FAKE_KIMI_BUSY_COUNT: "2",
    FAKE_KIMI_PROMPT_LOG: promptLog,
  });

  const id = nextId();
  harness.sendRequest(id, "turn/start", {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    clientRequestId: clientRequestId(),
    input: [{ type: "text", text: "Say hi", mentions: [] }],
    options: session.options,
  });
  const accepted = await harness.waitForResponse(id);
  expect(accepted.error).toBeUndefined();

  const settled = await waitForTurnSettlement(session.threadId);

  // The turn must complete normally once the busy window passes: Kimi rejected
  // the prompt without queueing it, so retrying is safe and the reply must
  // arrive. A provider.error here means the busy rejection killed the turn.
  const boundary = settled.find((delta) => delta.kind === "turn.boundary");
  expect(
    boundary,
    `expected a completed turn boundary, got deltas: ${JSON.stringify(settled.map((delta) => delta.kind))}`,
  ).toMatchObject({ status: "completed" });
  expect(settled.some((delta) => delta.kind === "provider.error")).toBe(false);
  expect(JSON.stringify(harness.messages)).toContain("ok from fake kimi");

  // The input was accepted exactly once and the bounded retry re-sent only the
  // wire prompt Kimi had rejected: 2 busy rejections + 1 success.
  expect(settled.filter((delta) => delta.kind === "input.accepted")).toHaveLength(1);
  expect(promptCount(promptLog)).toBe(3);
}, 30_000);

it("fails a persistently busy turn visibly after the bounded retries, with Kimi's reason", async () => {
  const promptLog = join(workspaceDir, "prompts.log");
  const session = await startFakeKimiSession({
    FAKE_KIMI_MODE: "always-busy",
    FAKE_KIMI_PROMPT_LOG: promptLog,
  });

  const id = nextId();
  harness.sendRequest(id, "turn/start", {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    clientRequestId: clientRequestId(),
    input: [{ type: "text", text: "Say hi", mentions: [] }],
    options: session.options,
  });
  const accepted = await harness.waitForResponse(id);
  expect(accepted.error).toBeUndefined();

  const settled = await waitForTurnSettlement(session.threadId);

  const failure = settled.find((delta) => delta.kind === "provider.error");
  expect(
    failure,
    `expected a visible provider.error, got deltas: ${JSON.stringify(settled.map((delta) => delta.kind))}`,
  ).toBeDefined();
  expect(JSON.stringify(failure)).toContain("another turn is already in progress");
  expect(settled.some((delta) => delta.kind === "turn.boundary" && delta.status === "completed")).toBe(false);

  // Bounded: initial attempt plus the SDK's three busy retries, never more.
  await vi.waitFor(() => expect(promptCount(promptLog)).toBe(4), { timeout: 10_000 });
}, 40_000);

it("never resends ambiguous input: a bare end_turn stays a single prompt with the existing warning", async () => {
  const promptLog = join(workspaceDir, "prompts.log");
  const session = await startFakeKimiSession({
    FAKE_KIMI_MODE: "end-turn-empty",
    FAKE_KIMI_PROMPT_LOG: promptLog,
  });

  const id = nextId();
  harness.sendRequest(id, "turn/start", {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    clientRequestId: clientRequestId(),
    input: [{ type: "text", text: "Say hi", mentions: [] }],
    options: session.options,
  });
  await harness.waitForResponse(id);

  const settled = await waitForTurnSettlement(session.threadId);

  expect(settled.find((delta) => delta.kind === "turn.boundary")).toMatchObject({
    status: "completed",
  });
  expect(settled.some((delta) => delta.kind === "provider.warning")).toBe(true);
  // Well past the SDK quiet window: an ambiguous end_turn must never be
  // retried, because the agent may have queued the prompt internally.
  await new Promise((resolveWait) => setTimeout(resolveWait, 3_000));
  expect(promptCount(promptLog)).toBe(1);
}, 30_000);

it("settles a stop during the busy wait and sends nothing further to the agent", async () => {
  const promptLog = join(workspaceDir, "prompts.log");
  const session = await startFakeKimiSession({
    FAKE_KIMI_MODE: "always-busy",
    FAKE_KIMI_PROMPT_LOG: promptLog,
  });

  const id = nextId();
  harness.sendRequest(id, "turn/start", {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    clientRequestId: clientRequestId(),
    input: [{ type: "text", text: "Say hi", mentions: [] }],
    options: session.options,
  });
  await harness.waitForResponse(id);

  // Wait until the first busy rejection reached the bridge (the retry wait is
  // now running), then stop the thread inside that window.
  await vi.waitFor(() => expect(promptCount(promptLog)).toBeGreaterThanOrEqual(1), {
    timeout: 10_000,
  });
  const stopId = nextId();
  harness.sendRequest(stopId, "thread/stop", {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    intent: "interrupt",
    activeTurnId: null,
  });
  const stopped = await harness.waitForResponse(stopId);
  expect(stopped.error).toBeUndefined();
  expect(stopped.result).toMatchObject({ ok: true });

  // No further prompts may reach the agent after the stop, even after the
  // quiet window that would have triggered the next retry.
  const countAtStop = promptCount(promptLog);
  await new Promise((resolveWait) => setTimeout(resolveWait, 3_500));
  expect(promptCount(promptLog)).toBe(countAtStop);

  // The session is gone: a new turn on the same thread is rejected instead of
  // silently resurrecting work.
  const restartId = nextId();
  harness.sendRequest(restartId, "turn/start", {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    clientRequestId: clientRequestId(),
    input: [{ type: "text", text: "again", mentions: [] }],
    options: session.options,
  });
  const restarted = await harness.waitForResponse(restartId);
  expect(restarted.error).toBeDefined();
  startedThreads.splice(startedThreads.indexOf(session), 1);
}, 30_000);
