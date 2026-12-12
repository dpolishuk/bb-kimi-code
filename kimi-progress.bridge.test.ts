import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  experimental_assembleCapturedThreadEvents as assembleCapturedThreadEvents,
  experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Real-bridge coverage for Kimi 2.9.0 turn-progress behaviors through the
// composed plugin bridge (host.ts) and the kit's real delta assembler:
//
// - #5357 failed turns: a model request that fails after the turn started
//   rejects session/prompt with -32603 + data.code instead of a bare end_turn.
//   bb must show a typed provider/error and fail the turn — never the 2.7.3
//   empty successful turn with the generic "ended the turn without replying"
//   warning.
// - #5417 retry progress: the SDK advertises no clientCapabilities
//   session.notices, so Kimi streams the retry status as assistant-visible
//   text; it must appear in the turn before the answer, exactly once.
// - #5525 live command output: with no client terminal capability a running
//   command's cumulative output arrives as status-less tool_call_update
//   notifications; bb must show the output before the command completes and
//   must not duplicate it in the final result.
//
// The fake ACP agent (fixtures/fake-kimi-acp.mjs, modes fail-turn /
// retry-progress / live-output) reproduces the exact wire shapes from the
// upstream PR diffs. Set BB_KIMI_HOST_ENTRY=./dist/host.js to run against the
// built bundle.

const HOST_ENTRY = process.env.BB_KIMI_HOST_ENTRY === "./dist/host.js"
  // @ts-expect-error The built bundle does not ship type declarations.
  ? await import("./dist/host.js")
  : await import("./host.js");

const FAKE_AGENT_PATH = fileURLToPath(
  new URL("./fixtures/fake-kimi-acp.mjs", import.meta.url),
);

const LIVE_OUTPUT_FIRST = "ready\n";
const LIVE_OUTPUT_SECOND = "ready\nstill running\n";

type BridgeEvent = Record<string, unknown> & { type?: string };

let workspaceDir: string;
let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
let startedThreads: Array<{ threadId: string; providerThreadId: string }>;
let requestId: number;
let threadCounter: number;

beforeEach(async () => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-kimi-progress-"));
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

function events(threadId: string): BridgeEvent[] {
  const messages = harness.messages.filter((message) => {
    if (message.method !== "thread/delta") {
      return false;
    }
    const params = message.params as { threadId?: string };
    return params.threadId === threadId;
  });
  return assembleCapturedThreadEvents(messages, "kimi-code") as BridgeEvent[];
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
  const threadId = `thr_progress_${process.pid}_${threadCounter}`;
  const options = {
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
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

async function waitForEvent(
  threadId: string,
  predicate: (event: BridgeEvent) => boolean,
  what: string,
): Promise<void> {
  await vi.waitFor(
    () => {
      expect(events(threadId).some(predicate), `timed out waiting for ${what}`).toBe(true);
    },
    { timeout: 25_000, interval: 100 },
  );
}

function turnCompletions(threadId: string): BridgeEvent[] {
  return events(threadId).filter((event) => event.type === "turn/completed");
}

function providerErrors(threadId: string): BridgeEvent[] {
  return events(threadId).filter((event) => event.type === "provider/error");
}

function emptySuccessWarnings(threadId: string): BridgeEvent[] {
  return events(threadId).filter(
    (event) =>
      event.type === "provider/warning" &&
      JSON.stringify(event).includes("ended the turn without replying"),
  );
}

it("surfaces a failed model request as a typed provider error, never an empty successful turn", async () => {
  const session = await startFakeKimiSession({ FAKE_KIMI_MODE: "fail-turn" });

  await startTurn(session, "Say hi");
  await waitForEvent(
    session.threadId,
    (event) => event.type === "provider/error",
    "the typed provider error",
  );

  await vi.waitFor(
    () => {
      expect(turnCompletions(session.threadId).length).toBeGreaterThanOrEqual(1);
    },
    { timeout: 25_000, interval: 100 },
  );

  const errors = providerErrors(session.threadId);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({ scope: expect.objectContaining({ kind: "turn" }) });
  // The typed failure carries Kimi's real reason, not a generic label.
  expect(JSON.stringify(errors[0])).toContain("The example service is not ready yet.");

  // The turn fails: no completed-empty success, no generic warning, no
  // fabricated assistant reply.
  const completions = turnCompletions(session.threadId);
  expect(completions).toHaveLength(1);
  expect(completions[0]).toMatchObject({ status: "failed" });
  expect(emptySuccessWarnings(session.threadId)).toHaveLength(0);
  const assistantItems = events(session.threadId).filter(
    (event) =>
      (event.type === "item/started" || event.type === "item/completed") &&
      (event.item as { type?: string } | undefined)?.type === "agentMessage",
  );
  expect(assistantItems).toHaveLength(0);
}, 40_000);

it("keeps retry progress visibly active in the turn before the answer, exactly once", async () => {
  const session = await startFakeKimiSession({ FAKE_KIMI_MODE: "retry-progress" });

  await startTurn(session, "Trigger a retry");
  await waitForEvent(
    session.threadId,
    (event) => event.type === "turn/completed",
    "the turn to complete",
  );

  const all = events(session.threadId);
  expect(all.some((event) => event.type === "provider/error")).toBe(false);
  expect(turnCompletions(session.threadId).at(-1)).toMatchObject({ status: "completed" });

  // The retry status and the answer stream as assistant text, in order. The
  // streamed deltas carry each exactly once (the completed item then holds
  // the full text as usual).
  const streamed = all
    .filter((event) => event.type === "item/agentMessage/delta")
    .map((event) => String(event.delta ?? ""))
    .join("");
  const retryIndex = streamed.indexOf("Model request failed; retrying (attempt 2)");
  const answerIndex = streamed.indexOf("Recovered.");
  expect(retryIndex, `expected the retry status in the turn, got ${JSON.stringify(streamed)}`).toBeGreaterThanOrEqual(0);
  expect(answerIndex).toBeGreaterThanOrEqual(0);
  expect(retryIndex).toBeLessThan(answerIndex);
  // Exactly once: the status is not duplicated across the stream.
  expect(streamed.match(/retrying \(attempt 2\)/g)).toHaveLength(1);
  // The completed assistant item carries the same text once.
  const completedItem = all.find(
    (event) =>
      event.type === "item/completed" &&
      (event.item as { type?: string } | undefined)?.type === "agentMessage",
  ) as { item?: { text?: string } } | undefined;
  expect(completedItem?.item?.text).toBe(streamed);
}, 40_000);

it("streams a running command's output before completion without duplicating the final output", async () => {
  const session = await startFakeKimiSession({
    FAKE_KIMI_MODE: "live-output",
    FAKE_KIMI_LIVE_OUTPUT_DELAY_MS: "400",
    FAKE_KIMI_LIVE_OUTPUT_FIRST: LIVE_OUTPUT_FIRST,
    FAKE_KIMI_LIVE_OUTPUT_SECOND: LIVE_OUTPUT_SECOND,
  });

  await startTurn(session, "Run the slow command");
  await waitForEvent(
    session.threadId,
    (event) => event.type === "turn/completed",
    "the turn to complete",
  );

  const all = events(session.threadId);
  const outputDeltas = all.filter((event) => event.type === "item/commandExecution/outputDelta");
  const commandCompletionIndex = all.findIndex(
    (event) =>
      event.type === "item/completed" &&
      (event.item as { type?: string } | undefined)?.type === "commandExecution",
  );
  expect(commandCompletionIndex, "expected the command item to complete").toBeGreaterThanOrEqual(0);

  // Live output: at least one output delta lands BEFORE the command item
  // completes — the user watches the command run instead of waiting for it.
  const firstDeltaIndex = all.findIndex((event) => event.type === "item/commandExecution/outputDelta");
  expect(
    firstDeltaIndex,
    `expected live command output before completion, got ${JSON.stringify(all.map((event) => event.type))}`,
  ).toBeGreaterThanOrEqual(0);
  expect(firstDeltaIndex).toBeLessThan(commandCompletionIndex);

  // The streamed deltas concatenate to the final output exactly: nothing
  // duplicated, nothing lost.
  const streamed = outputDeltas.map((event) => String(event.delta ?? "")).join("");
  expect(streamed).toBe(LIVE_OUTPUT_SECOND);
  const completion = all[commandCompletionIndex] as { item?: { aggregatedOutput?: string } };
  expect(completion.item?.aggregatedOutput).toBe(LIVE_OUTPUT_SECOND);
}, 40_000);
