import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Real-bridge coverage for Kimi 2.9.0 agent-started turns (PRs #5447/#5586):
// the fake ACP agent (fixtures/fake-kimi-acp.mjs, mode "agent-turn") streams a
// notification burst with no prompt in flight and rejects a prompt that
// arrives during the burst with the exact Kimi busy shape. The tests drive the
// composed plugin bridge (host.ts) in-process, asserting native bb events
// (turn.open / item.open / item.textDelta / turn.boundary) through the real
// SDK assembler: the autonomous burst must surface as exactly one bb turn,
// and a prompt submitted during it must be busy-retried and answered exactly
// once — never silently queued behind an empty successful turn. Set
// BB_KIMI_HOST_ENTRY=./dist/host.js to run against the built bundle.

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

const NOTIFY_TEXT = "Background task finished: 4";

type Delta = Record<string, unknown> & { kind?: string };

let workspaceDir: string;
let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
let startedThreads: Array<{ threadId: string; providerThreadId: string }>;
let requestId: number;
let threadCounter: number;

beforeEach(async () => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-kimi-autonomous-"));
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
  const threadId = `thr_autonomous_${process.pid}_${threadCounter}`;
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

async function startTurn(
  session: Awaited<ReturnType<typeof startFakeKimiSession>>,
  text: string,
): Promise<void> {
  const id = nextId();
  harness.sendRequest(id, "turn/start", {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    clientRequestId: clientRequestId(),
    input: [{ type: "text", text, mentions: [] }],
    options: session.options,
  });
  const accepted = await harness.waitForResponse(id);
  expect(accepted.error).toBeUndefined();
}

function turnOpens(threadId: string): Delta[] {
  return deltas(threadId).filter((delta) => delta.kind === "turn.open");
}

function turnBoundaries(threadId: string): Delta[] {
  return deltas(threadId).filter((delta) => delta.kind === "turn.boundary");
}

async function waitForTurnBoundaryCount(threadId: string, count: number): Promise<void> {
  await vi.waitFor(
    () => {
      expect(turnBoundaries(threadId).length).toBeGreaterThanOrEqual(count);
    },
    { timeout: 25_000, interval: 100 },
  );
}

async function waitForTurnOpenCount(threadId: string, count: number): Promise<void> {
  await vi.waitFor(
    () => {
      expect(turnOpens(threadId).length).toBeGreaterThanOrEqual(count);
    },
    { timeout: 25_000, interval: 100 },
  );
}

it("streams an agent-started notification turn as exactly one native bb turn", async () => {
  const promptLog = join(workspaceDir, "prompts.log");
  const session = await startFakeKimiSession({
    FAKE_KIMI_MODE: "agent-turn",
    FAKE_KIMI_PROMPT_LOG: promptLog,
    FAKE_KIMI_NOTIFY_TEXT: NOTIFY_TEXT,
  });

  await startTurn(session, "Say hi");
  await waitForTurnBoundaryCount(session.threadId, 1);

  // The engine starts a turn on its own after the prompt's end_turn: the
  // bridge must surface it as a second bb turn (turn.open), stream its text,
  // and close it (turn.boundary) once the updates stop.
  await waitForTurnOpenCount(session.threadId, 2);
  await waitForTurnBoundaryCount(session.threadId, 2);

  const all = deltas(session.threadId);
  const secondOpenIndex = all.findIndex(
    (delta, index) =>
      delta.kind === "turn.open" &&
      all.findIndex((candidate) => candidate.kind === "turn.open") !== index,
  );
  const agentTurnDeltas = all.slice(secondOpenIndex);
  expect(
    agentTurnDeltas.some((delta) => delta.kind === "item.textDelta"),
    `expected assistant text in the agent-started turn, got ${JSON.stringify(all.map((delta) => delta.kind))}`,
  ).toBe(true);
  expect(JSON.stringify(agentTurnDeltas)).toContain(NOTIFY_TEXT);
  expect(turnBoundaries(session.threadId).at(-1)).toMatchObject({ status: "completed" });

  // No duplicate autonomous turns: exactly one prompt turn plus one
  // agent-started turn, each closed once, even past another quiet window.
  await new Promise((resolveWait) => setTimeout(resolveWait, 6_000));
  expect(turnOpens(session.threadId)).toHaveLength(2);
  expect(turnBoundaries(session.threadId)).toHaveLength(2);
  expect(deltas(session.threadId).some((delta) => delta.kind === "provider.error")).toBe(false);
}, 40_000);

it("busy-retries a prompt submitted during the agent-started turn and answers it exactly once", async () => {
  const promptLog = join(workspaceDir, "prompts.log");
  const session = await startFakeKimiSession({
    FAKE_KIMI_MODE: "agent-turn",
    FAKE_KIMI_PROMPT_LOG: promptLog,
    FAKE_KIMI_NOTIFY_TEXT: NOTIFY_TEXT,
    // Keep the busy window comfortably wider than the SDK quiet wait so the
    // first retry lands while the engine is still busy, proving the retry
    // path rather than a lucky post-window submit.
    FAKE_KIMI_NOTIFY_WINDOW_MS: "4000",
  });

  await startTurn(session, "Say hi");
  await waitForTurnBoundaryCount(session.threadId, 1);

  // Wait until the agent-started turn is streaming (its turn.open means the
  // engine-side busy window is active), then submit a prompt into it.
  await waitForTurnOpenCount(session.threadId, 2);
  await startTurn(session, "What did the background task compute?");

  // The bridge closes the agent-started turn and sends the prompt; the fake
  // rejects it busy while the window lasts, the shim normalizes the error,
  // and the SDK retry delivers it once the engine quiets down.
  await waitForTurnBoundaryCount(session.threadId, 3);

  const all = deltas(session.threadId);
  const opens = all
    .map((delta, index) => ({ delta, index }))
    .filter(({ delta }) => delta.kind === "turn.open");
  expect(opens).toHaveLength(3);
  const promptTurnDeltas = all.slice(opens[2]!.index);
  expect(
    promptTurnDeltas.some((delta) => delta.kind === "turn.boundary" && delta.status === "completed"),
    `expected the submitted prompt's turn to complete, got ${JSON.stringify(promptTurnDeltas.map((delta) => delta.kind))}`,
  ).toBe(true);
  // No empty successful turn: the prompt's own turn carries the agent's
  // answer, so the input was not silently queued behind a bare end_turn.
  expect(JSON.stringify(promptTurnDeltas)).toContain("ok from fake kimi");
  expect(all.some((delta) => delta.kind === "provider.error")).toBe(false);
  expect(all.filter((delta) => delta.kind === "input.accepted")).toHaveLength(2);

  // Wire accounting: prompt 1 once, prompt 2 rejected busy at least once and
  // then delivered exactly once — no duplicates, no drops.
  await vi.waitFor(() => expect(promptCount(promptLog)).toBeGreaterThanOrEqual(3), {
    timeout: 10_000,
  });
  const total = promptCount(promptLog);
  expect(total).toBeLessThanOrEqual(5);
}, 40_000);
