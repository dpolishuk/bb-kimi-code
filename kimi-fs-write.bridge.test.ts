import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  experimental_assembleCapturedThreadEvents as assembleCapturedThreadEvents,
  experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Real-bridge coverage for Kimi fs/write_text_file visibility (bb thread
// thr_n2k3j2q4y9: 41 thread-scoped acp/fs/write provider/unhandled events).
// The fake ACP agent (fixtures/fake-kimi-acp.mjs, modes fs-write-merged /
// fs-write-unmatched) delegates writes exactly like Kimi: an in-turn edit
// sends a native edit tool_call plus fs/write_text_file for the same path,
// while an autonomous write (hidden background turn on 2.7.3) sends
// fs/write_text_file with no prompt in flight and no preceding session/update.
// Assertions run on canonical events assembled from the captured thread/delta
// wire through the kit's real delta assembler: every successful write must
// surface as a native fileChange with turn attribution — never only as
// provider/unhandled — a native edit plus its fs/write must produce exactly
// one fileChange, and a failed write must stay an error with no lingering
// turn. Set BB_KIMI_HOST_ENTRY=./dist/host.js to run against the built bundle.

const HOST_ENTRY = process.env.BB_KIMI_HOST_ENTRY === "./dist/host.js"
  // @ts-expect-error The built bundle does not ship type declarations.
  ? await import("./dist/host.js")
  : await import("./host.js");

const FAKE_AGENT_PATH = fileURLToPath(
  new URL("./fixtures/fake-kimi-acp.mjs", import.meta.url),
);

const WRITE_CONTENT = "written by fake kimi\n";

type BridgeEvent = Record<string, unknown> & { type?: string };

let workspaceDir: string;
let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
let startedThreads: Array<{ threadId: string; providerThreadId: string }>;
let requestId: number;
let threadCounter: number;

beforeEach(async () => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-kimi-fs-write-"));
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

function fileChangesFor(threadId: string, path: string): BridgeEvent[] {
  return events(threadId).filter((event) => {
    if (event.type !== "item/completed") {
      return false;
    }
    const item = event.item as { type?: string; changes?: Array<{ path?: string }> } | undefined;
    return (
      item?.type === "fileChange" &&
      (item.changes ?? []).some((change) => change.path === path)
    );
  });
}

function unhandledFsWrites(threadId: string): BridgeEvent[] {
  return events(threadId).filter(
    (event) => event.type === "provider/unhandled" && event.rawType === "acp/fs/write",
  );
}

function turnEvents(threadId: string, type: "turn/started" | "turn/completed"): BridgeEvent[] {
  return events(threadId).filter((event) => event.type === type);
}

function fsWriteLogEntries(logPath: string): Array<{ path: string; error: unknown }> {
  if (!existsSync(logPath)) {
    return [];
  }
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { path: string; error: unknown });
}

type FakeKimiExecutionOptions = {
  permissionMode: string;
  permissionScope: string;
  approvalReviewer: string | null;
  permissionEscalation: string | null;
};

const DEFAULT_EXECUTION_OPTIONS: FakeKimiExecutionOptions = {
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
};

async function startFakeKimiSession(
  env: Record<string, string>,
  executionOptions: Partial<FakeKimiExecutionOptions> = {},
): Promise<{
  threadId: string;
  providerThreadId: string;
  options: FakeKimiExecutionOptions & {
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
  const threadId = `thr_fs_write_${process.pid}_${threadCounter}`;
  const options = {
    ...DEFAULT_EXECUTION_OPTIONS,
    ...executionOptions,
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

async function waitForTurnCompletedCount(threadId: string, count: number): Promise<void> {
  await vi.waitFor(
    () => {
      expect(turnEvents(threadId, "turn/completed").length).toBeGreaterThanOrEqual(count);
    },
    { timeout: 25_000, interval: 100 },
  );
}

async function waitForFsWriteAnswered(logPath: string): Promise<void> {
  await vi.waitFor(() => expect(fsWriteLogEntries(logPath).length).toBeGreaterThanOrEqual(1), {
    timeout: 15_000,
    interval: 100,
  });
}

// The write's visibility settles when either the native fileChange or the
// thread-scoped fallback shows up on the assembled event stream.
async function waitForWriteVisibility(threadId: string, path: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(
        fileChangesFor(threadId, path).length + unhandledFsWrites(threadId).length,
      ).toBeGreaterThan(0);
    },
    { timeout: 15_000, interval: 100 },
  );
}

it("merges an in-turn fs/write into the native edit tool call without a duplicate fileChange", async () => {
  const writePath = join(workspaceDir, "merged.txt");
  const writeLog = join(workspaceDir, "fs-write.log");
  const session = await startFakeKimiSession({
    FAKE_KIMI_MODE: "fs-write-merged",
    FAKE_KIMI_FS_WRITE_PATH: writePath,
    FAKE_KIMI_FS_WRITE_CONTENT: WRITE_CONTENT,
    FAKE_KIMI_FS_WRITE_LOG: writeLog,
  });

  await startTurn(session, "Write merged.txt");
  await waitForTurnCompletedCount(session.threadId, 1);
  await waitForFsWriteAnswered(writeLog);
  await waitForWriteVisibility(session.threadId, writePath);

  // The native edit tool call and the delegated fs/write describe one write:
  // exactly one fileChange, attributed to the prompt turn, carrying the diff.
  const changes = fileChangesFor(session.threadId, writePath);
  expect(
    changes,
    `expected exactly one fileChange for ${writePath}, got ${JSON.stringify(events(session.threadId).map((event) => event.type))}`,
  ).toHaveLength(1);
  expect(changes[0]).toMatchObject({ scope: { kind: "turn" } });
  expect(unhandledFsWrites(session.threadId)).toHaveLength(0);
  expect(events(session.threadId).some((event) => event.type === "provider/error")).toBe(false);

  // The write really happened and the client answered it successfully.
  expect(readFileSync(writePath, "utf8")).toBe(WRITE_CONTENT);
  const log = fsWriteLogEntries(writeLog);
  expect(log).toHaveLength(1);
  expect(log[0]).toMatchObject({ path: writePath, error: null });
}, 40_000);

it("surfaces an autonomous fs/write with no open turn as a native fileChange, not provider/unhandled", async () => {
  const writePath = join(workspaceDir, "autonomous.txt");
  const writeLog = join(workspaceDir, "fs-write.log");
  const session = await startFakeKimiSession({
    FAKE_KIMI_MODE: "fs-write-unmatched",
    FAKE_KIMI_FS_WRITE_PATH: writePath,
    FAKE_KIMI_FS_WRITE_CONTENT: WRITE_CONTENT,
    FAKE_KIMI_FS_WRITE_LOG: writeLog,
  });

  await startTurn(session, "Say hi");
  await waitForTurnCompletedCount(session.threadId, 1);
  await waitForFsWriteAnswered(writeLog);
  await waitForWriteVisibility(session.threadId, writePath);

  // The write really happened; bb must show it as a native fileChange with
  // turn attribution — the thread-scoped provider/unhandled fallback observed
  // on thr_n2k3j2q4y9 is the failure mode this test pins.
  expect(readFileSync(writePath, "utf8")).toBe(WRITE_CONTENT);
  expect(
    unhandledFsWrites(session.threadId),
    `successful write must not surface as provider/unhandled: ${JSON.stringify(unhandledFsWrites(session.threadId))}`,
  ).toHaveLength(0);
  const changes = fileChangesFor(session.threadId, writePath);
  expect(
    changes,
    `expected a native fileChange for the autonomous write, got ${JSON.stringify(events(session.threadId).map((event) => event.type))}`,
  ).toHaveLength(1);
  expect(changes[0]).toMatchObject({ scope: { kind: "turn" } });

  // No synthetic turn left running: past the SDK agent-turn quiet window every
  // opened turn has completed.
  await new Promise((resolveWait) => setTimeout(resolveWait, 6_500));
  expect(turnEvents(session.threadId, "turn/started").length).toBe(
    turnEvents(session.threadId, "turn/completed").length,
  );
  expect(events(session.threadId).some((event) => event.type === "provider/error")).toBe(false);
}, 40_000);

it("keeps a failed autonomous write an error with no successful fileChange and no lingering turn", async () => {
  const outsidePath = join(tmpdir(), `bb-kimi-outside-${process.pid}.txt`);
  const writeLog = join(workspaceDir, "fs-write.log");
  const session = await startFakeKimiSession(
    {
      FAKE_KIMI_MODE: "fs-write-unmatched",
      FAKE_KIMI_FS_WRITE_PATH: outsidePath,
      FAKE_KIMI_FS_WRITE_CONTENT: WRITE_CONTENT,
      FAKE_KIMI_FS_WRITE_LOG: writeLog,
    },
    { permissionMode: "accept-edits", permissionScope: "workspace", approvalReviewer: "user", permissionEscalation: "ask" },
  );

  await startTurn(session, "Say hi");
  await waitForTurnCompletedCount(session.threadId, 1);
  await waitForFsWriteAnswered(writeLog);

  // accept-edits denies writes outside the workspace: the client answers the
  // agent with an error, the file is not written, and no successful fileChange
  // may appear — the failure stays an error. Wait out the SDK agent-turn quiet
  // window so a late failed fileChange or a lingering synthetic turn cannot
  // hide behind the assertion.
  await new Promise((resolveWait) => setTimeout(resolveWait, 6_500));
  const log = fsWriteLogEntries(writeLog);
  expect(log[0]?.error).toMatchObject({ code: -32000 });
  expect(existsSync(outsidePath)).toBe(false);
  // Exactly one fileChange for the path, and it is failed: a zero-length loop
  // here would pass vacuously even if the write never surfaced at all.
  const changes = fileChangesFor(session.threadId, outsidePath);
  expect(
    changes,
    `expected exactly one failed fileChange for ${outsidePath}, got ${JSON.stringify(events(session.threadId).map((event) => event.type))}`,
  ).toHaveLength(1);
  expect((changes[0]!.item as { status?: string }).status).toBe("failed");
  expect(turnEvents(session.threadId, "turn/started").length).toBe(
    turnEvents(session.threadId, "turn/completed").length,
  );
  rmSync(outsidePath, { force: true });
}, 40_000);