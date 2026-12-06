import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  experimental_assembleCapturedThreadEvents as assembleCapturedThreadEvents,
  experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { afterEach, beforeEach, expect, it } from "vitest";

import { kimiCommand, kimiLaunchSpec, probeKimiVersion } from "./kimi-live.harness.js";

// Live verification of fs/write_text_file visibility through the actual
// plugin (bb thread thr_n2k3j2q4y9: 41 thread-scoped acp/fs/write
// provider/unhandled events on Kimi 2.7.3). Two real scenarios: an in-turn
// edit (Kimi streams a native edit tool_call and delegates the write via
// fs/write_text_file — must surface as exactly one native fileChange, never
// duplicated) and an autonomous background-Agent write (the write arrives
// with no prompt turn open — must still surface as a native fileChange with
// turn attribution, never only as provider/unhandled). Assertions run on
// canonical events assembled from the captured thread/delta wire through the
// kit's real delta assembler. Runs only when BB_KIMI_LIVE=1 is set explicitly;
// BB_KIMI_COMMAND selects the binary; BB_KIMI_HOST_ENTRY=./dist/host.js tests
// the built artifact. Spends model tokens.
const LIVE = process.env.BB_KIMI_LIVE === "1";
const itLive = LIVE ? it : it.skip;

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-kimi-fs-write-live-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

type Bridge = (typeof import("./host.js"))["experimental_providerBridge"];
type Harness = ReturnType<typeof createBridgeJsonRpcTestHarness>;
type Delta = Record<string, unknown> & { kind?: string };
type BridgeEvent = Record<string, unknown> & { type?: string };

interface Session {
  threadId: string;
  providerThreadId: string;
  options: ReturnType<typeof buildSessionOptions>;
}

function buildSessionOptions(extraEnv: Record<string, string>) {
  return {
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
    providerOptions: {
      acpDialect: "kimi",
      acpLaunchSpec: kimiLaunchSpec(extraEnv),
    },
  };
}

async function loadBridge(): Promise<Bridge> {
  const entry =
    process.env.BB_KIMI_HOST_ENTRY === "./dist/host.js"
      // @ts-expect-error The built bundle does not ship type declarations.
      ? await import("./dist/host.js")
      : await import("./host.js");
  return entry.experimental_providerBridge as Bridge;
}

async function startBridge(): Promise<{ bridge: Bridge; harness: Harness }> {
  const bridge = await loadBridge();
  const harness = createBridgeJsonRpcTestHarness(bridge.handleLine);
  harness.sendRequest(1, "initialize", {
    client: { name: "kimi-live-fs-write", version: "0.1.0" },
    protocolVersion: 2,
  });
  const response = await harness.waitForResponse(1);
  expect(response.error).toBeUndefined();
  return { bridge, harness };
}

async function startSession(harness: Harness): Promise<Session> {
  const sessionOptions = buildSessionOptions({});
  harness.sendRequest(2, "thread/start", {
    threadId: `thr_fs_write_live_${process.pid}`,
    cwd: workspaceDir,
    instructionMode: "replace",
    options: sessionOptions,
  });
  const response = await harness.waitForResponse(2);
  expect(response.error).toBeUndefined();
  const { providerThreadId } = response.result as { providerThreadId: string };
  return {
    threadId: `thr_fs_write_live_${process.pid}`,
    providerThreadId,
    options: sessionOptions,
  };
}

async function stopSession(harness: Harness, session: Session): Promise<void> {
  harness.sendRequest(99, "thread/stop", {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    intent: "release",
    activeTurnId: null,
  });
  await harness.waitForResponse(99).catch(() => undefined);
  harness.restore();
}

function deltas(harness: Harness, threadId: string): Delta[] {
  return harness.messages
    .filter((message) => message.method === "thread/delta")
    .flatMap((message) => {
      const params = message.params as { threadId?: string; deltas?: Delta[] };
      return params.threadId === threadId ? (params.deltas ?? []) : [];
    });
}

function events(harness: Harness, threadId: string): BridgeEvent[] {
  const messages = harness.messages.filter((message) => {
    if (message.method !== "thread/delta") {
      return false;
    }
    const params = message.params as { threadId?: string };
    return params.threadId === threadId;
  });
  return assembleCapturedThreadEvents(messages, "kimi-code") as BridgeEvent[];
}

function fileChangesFor(harness: Harness, threadId: string, path: string): BridgeEvent[] {
  return events(harness, threadId).filter((event) => {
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

function unhandledFsWrites(harness: Harness, threadId: string): BridgeEvent[] {
  return events(harness, threadId).filter(
    (event) => event.type === "provider/unhandled" && event.rawType === "acp/fs/write",
  );
}

function turnDeltaCount(harness: Harness, threadId: string, kind: "turn.open" | "turn.boundary"): number {
  return deltas(harness, threadId).filter((delta) => delta.kind === kind).length;
}

// Pumps bridge work and auto-answers permission interactions, then evaluates
// the predicate; loops until the predicate holds or the deadline passes.
async function pumpOnce(bridge: Bridge, harness: Harness, answered: Set<unknown>): Promise<void> {
  await harness.flushWork();
  for (const message of harness.messages) {
    if (
      message.method === "interaction/request" &&
      message.id !== undefined &&
      !answered.has(message.id)
    ) {
      answered.add(message.id);
      bridge.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: { decision: "allow_once", grantedPermissions: null },
        }),
      );
    }
  }
}

async function waitFor(
  bridge: Bridge,
  harness: Harness,
  answered: Set<unknown>,
  predicate: () => boolean,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await pumpOnce(bridge, harness, answered);
    if (predicate()) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const CLIENT_REQUEST_ID_ALPHABET = "23456789abcdefghijkmnpqrstuvwxyz";

function clientRequestId(): string {
  let suffix = "";
  for (let index = 0; index < 10; index += 1) {
    suffix += CLIENT_REQUEST_ID_ALPHABET[Math.floor(Math.random() * CLIENT_REQUEST_ID_ALPHABET.length)];
  }
  return `creq_${suffix}`;
}

async function startTurn(harness: Harness, session: Session, text: string, requestId: number): Promise<void> {
  harness.sendRequest(requestId, "turn/start", {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    clientRequestId: clientRequestId(),
    input: [{ type: "text", text, mentions: [] }],
    options: session.options,
  });
  const accepted = await harness.waitForResponse(requestId);
  expect(accepted.error).toBeUndefined();
}

function printRunEvidence(): void {
  const pluginVersion = (JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version;
  const sdkVersion = (JSON.parse(
    readFileSync(new URL("./node_modules/@get-bb/plugin-sdk/package.json", import.meta.url), "utf8"),
  ) as { version: string }).version;
  console.info(
    `fs-write live run: kimi ${probeKimiVersion()} at ${kimiCommand()}, plugin ${pluginVersion}, SDK ${sdkVersion}`,
  );
}

itLive("surfaces an in-turn edit as exactly one native fileChange (no duplicate from fs/write)", async () => {
  printRunEvidence();
  const { bridge, harness } = await startBridge();
  const session = await startSession(harness);
  const answered = new Set<unknown>();
  const writePath = join(workspaceDir, "direct-note.txt");
  try {
    await startTurn(
      harness,
      session,
      `Write the file ${writePath} with content "hello-direct" using your file writing tool. ` +
        "Do not use the shell. After the file is written, reply with exactly: done",
      3,
    );
    await waitFor(
      bridge,
      harness,
      answered,
      () => existsSync(writePath),
      180_000,
      "the agent to write direct-note.txt",
    );
    await waitFor(
      bridge,
      harness,
      answered,
      () =>
        events(harness, session.threadId).some(
          (event) => event.type === "turn/completed",
        ),
      120_000,
      "the writing turn to complete",
    );

    const changes = fileChangesFor(harness, session.threadId, writePath);
    expect(
      changes,
      `expected exactly one native fileChange for ${writePath}, got ${JSON.stringify(events(harness, session.threadId).map((event) => event.type))}`,
    ).toHaveLength(1);
    expect(changes[0]).toMatchObject({ scope: { kind: "turn" } });
    expect(unhandledFsWrites(harness, session.threadId)).toHaveLength(0);
    expect(readFileSync(writePath, "utf8")).toContain("hello-direct");
    const completions = events(harness, session.threadId).filter((event) => event.type === "turn/completed");
    expect(completions.at(-1)).toMatchObject({ status: "completed" });
    expect(events(harness, session.threadId).some((event) => event.type === "provider/error")).toBe(false);
  } finally {
    await stopSession(harness, session);
  }
}, 360_000);

itLive("surfaces an autonomous background-Agent write as a native fileChange, not provider/unhandled", async () => {
  printRunEvidence();
  const { bridge, harness } = await startBridge();
  const session = await startSession(harness);
  const answered = new Set<unknown>();
  const writePath = join(workspaceDir, "bg-note.txt");
  try {
    await startTurn(
      harness,
      session,
      "Use the Agent tool exactly once with run_in_background set to true: launch a background subagent " +
        `with the prompt 'Write the file ${writePath} with content "hello-background" using your file ` +
        "writing tool, not the shell. Then reply with done'. Do not wait for it. " +
        "After launching it, reply with exactly: started",
      3,
    );
    await waitFor(
      bridge,
      harness,
      answered,
      () => existsSync(writePath),
      240_000,
      "the background subagent to write bg-note.txt",
    );
    // Let the notification turn and any write attribution settle.
    await waitFor(
      bridge,
      harness,
      answered,
      () =>
        fileChangesFor(harness, session.threadId, writePath).length > 0 ||
        unhandledFsWrites(harness, session.threadId).length > 0,
      180_000,
      "the background write to become visible (fileChange or provider/unhandled)",
    );
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    await pumpOnce(bridge, harness, answered);

    expect(readFileSync(writePath, "utf8")).toContain("hello-background");
    expect(
      unhandledFsWrites(harness, session.threadId),
      `autonomous write must not surface as provider/unhandled: ${JSON.stringify(unhandledFsWrites(harness, session.threadId))}`,
    ).toHaveLength(0);
    const changes = fileChangesFor(harness, session.threadId, writePath);
    expect(
      changes.length,
      `expected at least one native fileChange for ${writePath}, got ${JSON.stringify(events(harness, session.threadId).map((event) => event.type))}`,
    ).toBeGreaterThanOrEqual(1);
    for (const change of changes) {
      expect(change).toMatchObject({ scope: { kind: "turn" } });
    }
    expect(events(harness, session.threadId).some((event) => event.type === "provider/error")).toBe(false);

    // Let every opened turn close (the notification turn streams for a while;
    // the shim-opened write turn closes on the SDK quiet window) so the
    // recorded fixture captures the complete bounded lifecycle. The counts
    // must stay balanced across a full quiet window so a turn that opens
    // between the write turn's close and the notification turn cannot slip
    // into the fixture half-closed.
    for (;;) {
      await waitFor(
        bridge,
        harness,
        answered,
        () =>
          turnDeltaCount(harness, session.threadId, "turn.boundary") >=
          turnDeltaCount(harness, session.threadId, "turn.open"),
        180_000,
        "all opened turns to close",
      );
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      await pumpOnce(bridge, harness, answered);
      if (
        turnDeltaCount(harness, session.threadId, "turn.boundary") >=
        turnDeltaCount(harness, session.threadId, "turn.open")
      ) {
        break;
      }
    }

    // Fixture recording: BB_KIMI_FIXTURE_RECORD=<path> dumps the bridge's
    // outbound notifications as ndjson (workspace path and session id
    // redacted) for the committed replay fixture in fixtures-fs-write.test.ts.
    const fixturePath = process.env.BB_KIMI_FIXTURE_RECORD;
    if (fixturePath !== undefined) {
      const { writeFileSync, mkdirSync } = await import("node:fs");
      const { dirname } = await import("node:path");
      mkdirSync(dirname(fixturePath), { recursive: true });
      const redact = (text: string) =>
        text
          .split(workspaceDir).join("/tmp/bb-kimi-fixture")
          .split(session.providerThreadId).join("session_redacted")
          .split(session.threadId).join("thr_fixture");
      writeFileSync(
        fixturePath,
        harness.messages
          .map((message) => redact(JSON.stringify(message)))
          .join("\n") + "\n",
      );
    }
  } finally {
    await stopSession(harness, session);
  }
}, 480_000);