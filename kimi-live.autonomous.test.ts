import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { experimental_assembleCapturedThreadEvents as assembleCapturedThreadEvents, experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { afterEach, beforeEach, expect, it } from "vitest";

import { sanitizeKimiConfigToml } from "./fixtures/kimi-config.js";
import { kimiCommand, kimiLaunchSpec, probeKimiVersion } from "./kimi-live.harness.js";

// Live verification of MoonshotAI/kimi-code#5447 and #5586 through the actual
// plugin: Kimi 2.9.0 streams every engine-started turn (background-task
// notification, Stop-hook continuation, scheduled cron turn) over ACP
// session/update and rejects a prompt submitted during such a turn with
// -32600 turn.agent_busy, while 2.7.3 filtered those turns and answered the
// prompt with an early empty end_turn that silently queued the input. Every
// assertion targets native bb events (thread/delta: turn.open, item.textDelta,
// turn.boundary) through the real bridge/assembler. The kimi session journal
// (wire.jsonl turn.prompt origin.kind) is used ONLY as a timing oracle for
// submitting a prompt inside an engine-side turn that 2.7.3 does not stream;
// it is never asserted on. Runs only when BB_KIMI_LIVE=1 is set explicitly;
// BB_KIMI_COMMAND selects the binary; BB_KIMI_HOST_ENTRY=./dist/host.js tests
// the built artifact. Spends model tokens.
const LIVE = process.env.BB_KIMI_LIVE === "1";
const itLive = LIVE ? it : it.skip;

const DEFAULT_KIMI_HOME = join(homedir(), ".kimi-code");

let workspaceDir: string;
let isolatedHome: string | undefined;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-kimi-autonomous-live-"));
  isolatedHome = undefined;
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
  if (isolatedHome !== undefined) {
    rmSync(isolatedHome, { recursive: true, force: true });
  }
});

type Bridge = (typeof import("./host.js"))["experimental_providerBridge"];
type Harness = ReturnType<typeof createBridgeJsonRpcTestHarness>;
type Delta = Record<string, unknown> & { kind?: string };
type AssembledEvent = Record<string, unknown> & { type?: string };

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
    client: { name: "kimi-live-autonomous", version: "0.1.0" },
    protocolVersion: 2,
  });
  const response = await harness.waitForResponse(1);
  expect(response.error).toBeUndefined();
  return { bridge, harness };
}

async function startSession(
  harness: Harness,
  options: { extraEnv?: Record<string, string> } = {},
): Promise<Session> {
  const sessionOptions = buildSessionOptions(options.extraEnv ?? {});
  harness.sendRequest(2, "thread/start", {
    threadId: `thr_autonomous_live_${process.pid}`,
    cwd: workspaceDir,
    instructionMode: "replace",
    options: sessionOptions,
  });
  const response = await harness.waitForResponse(2);
  expect(response.error).toBeUndefined();
  const { providerThreadId } = response.result as { providerThreadId: string };
  return {
    threadId: `thr_autonomous_live_${process.pid}`,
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

function turnOpens(harness: Harness, threadId: string): Delta[] {
  return deltas(harness, threadId).filter((delta) => delta.kind === "turn.open");
}

function turnBoundaries(harness: Harness, threadId: string): Delta[] {
  return deltas(harness, threadId).filter((delta) => delta.kind === "turn.boundary");
}

// The assembled native bb events for the thread — the same stream the bb UI
// renders. Message-level identity (item ids per assistant message) exists
// only here; the raw bridge deltas key agent text per channel.
function assembledEvents(harness: Harness, threadId: string): AssembledEvent[] {
  const messages = harness.messages.filter((message) => {
    if (message.method !== "thread/delta") {
      return false;
    }
    const params = message.params as { threadId?: string };
    return params.threadId === threadId;
  });
  return assembleCapturedThreadEvents(messages, "kimi-code") as AssembledEvent[];
}

// Pumps bridge work and auto-answers permission interactions, then evaluates
// the predicate; loops until the predicate holds or the deadline passes.
async function pumpOnce(
  bridge: Bridge,
  harness: Harness,
  answered: Set<unknown>,
): Promise<void> {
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

// Waits until at least minOpens turns opened, every opened turn closed, and
// the counts stayed stable for 3s (so a just-closed autonomous turn and the
// probe turn's open cannot be mistaken for the final state).
async function waitForSettledTurns(
  bridge: Bridge,
  harness: Harness,
  answered: Set<unknown>,
  threadId: string,
  minOpens: number,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastCounts = "";
  let stableSince = 0;
  for (;;) {
    await pumpOnce(bridge, harness, answered);
    const opens = turnOpens(harness, threadId).length;
    const boundaries = turnBoundaries(harness, threadId).length;
    if (opens >= minOpens && boundaries >= opens) {
      const counts = `${opens}/${boundaries}`;
      if (counts === lastCounts && Date.now() - stableSince >= 3_000) {
        return;
      }
      if (counts !== lastCounts) {
        lastCounts = counts;
        stableSince = Date.now();
      }
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for turns to settle (opens=${opens}, boundaries=${boundaries})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// Contention evidence for the busy-window probes, asserted on the ASSEMBLED
// thread events (the assembler mints per-message item ids; raw bridge deltas
// key agent text per channel only, so message identity exists only here).
// Sound for both bb-turn shapes the SDK produces on 2.9.0 — the retried
// prompt either opens its own bb turn or folds into the still-open autonomous
// turn at the quiet window (both are documented bounded-turn behaviors):
//
// 1. Busy window: the probe's turn/input/accepted (tracked by its
//    clientRequestId) lands between the launching turn's completion and the
//    autonomous turn's completion, so the prompt attempt provably reached the
//    bridge while the autonomous turn was open (on 2.9.0 that attempt is
//    rejected turn.agent_busy and retried by the SDK — the deterministic
//    reject→retry→deliver-once wire accounting is pinned in-process by
//    kimi-autonomous.bridge.test.ts and kimi-busy.bridge.test.ts). A probe
//    that misses the window (short/laggy autonomous turn) fails here loudly
//    instead of passing without exercising the busy path.
// 2. Answered, no empty success: after the accept, a NEW agentMessage item
//    starts and streams text, and a completed turn follows it. The autonomous
//    turn's own reply is an earlier item, so it cannot masquerade as the
//    answer; the 2.7.3 empty success starts no new item and fails here
//    (defect evidence).
function expectBusyProbeAnswered(events: AssembledEvent[], probeRequestId: string): void {
  const indexOf = (predicate: (event: AssembledEvent) => boolean, from = 0): number =>
    events.findIndex((event, index) => index >= from && predicate(event));
  const isTurnStart = (event: AssembledEvent): boolean => event.type === "turn/started";
  const isTurnEnd = (event: AssembledEvent): boolean => event.type === "turn/completed";

  const launchStart = indexOf(isTurnStart);
  expect(launchStart, "the launching turn must start").toBeGreaterThanOrEqual(0);
  const launchEnd = indexOf(isTurnEnd, launchStart);
  expect(launchEnd, "the launching turn must complete").toBeGreaterThanOrEqual(0);
  const autonomousStart = indexOf(isTurnStart, launchEnd);
  expect(
    autonomousStart,
    "the autonomous turn must stream as its own bb turn (2.7.3 filters it — defect evidence)",
  ).toBeGreaterThanOrEqual(0);
  const autonomousEnd = indexOf(isTurnEnd, autonomousStart);
  expect(autonomousEnd, "the autonomous turn must complete after the probe landed").toBeGreaterThanOrEqual(0);

  const acceptedIndex = indexOf(
    (event) => event.type === "turn/input/accepted" && event.clientRequestId === probeRequestId,
  );
  expect(acceptedIndex, "the probe's turn/input/accepted must be recorded").toBeGreaterThanOrEqual(0);
  expect(
    acceptedIndex > launchEnd && acceptedIndex < autonomousEnd,
    "the probe must land inside the autonomous turn's busy window " +
      `(launch completed ${launchEnd} < input accepted ${acceptedIndex} < autonomous completed ${autonomousEnd}); ` +
      "a miss means the autonomous turn ended before the probe arrived — contention not exercised",
  ).toBe(true);

  const isAgentMessageStart = (event: AssembledEvent): boolean =>
    event.type === "item/started" &&
    typeof event.item === "object" &&
    event.item !== null &&
    (event.item as { type?: string }).type === "agentMessage";
  const continuationItem = indexOf(isAgentMessageStart, autonomousStart);
  expect(
    continuationItem,
    "the autonomous turn must carry its own agent-message reply",
  ).toBeGreaterThanOrEqual(0);
  const answerIndex = indexOf(isAgentMessageStart, acceptedIndex + 1);
  const itemSpans = events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => isAgentMessageStart(event))
    .map(({ event, index }) => {
      const id = (event.item as { id?: string }).id;
      const text = events
        .filter(
          (candidate) =>
            candidate.type === "item/agentMessage/delta" && candidate.itemId === id,
        )
        .map((candidate) => String(candidate.delta ?? ""))
        .join("");
      return `item@${index}: ${JSON.stringify(text.slice(0, 120))}`;
    });
  expect(
    answerIndex,
    "no empty successful turn: a new agentMessage item must carry the probe's answer after its " +
      `input was accepted; agent-message items: ${JSON.stringify(itemSpans)}`,
  ).toBeGreaterThanOrEqual(0);
  const answerItemId = (events[answerIndex]!.item as { id?: string }).id;
  expect(
    indexOf(
      (event) =>
        event.type === "item/agentMessage/delta" &&
        event.itemId === answerItemId &&
        String(event.delta ?? "").trim() !== "",
      answerIndex,
    ),
    "the probe's answer item must stream real text",
  ).toBeGreaterThanOrEqual(0);
  const completedAfterAnswer = indexOf(
    (event) => event.type === "turn/completed" && event.status === "completed",
    answerIndex,
  );
  expect(
    completedAfterAnswer,
    "the turn carrying the probe's answer must complete",
  ).toBeGreaterThanOrEqual(0);
}

const CLIENT_REQUEST_ID_ALPHABET = "23456789abcdefghijkmnpqrstuvwxyz";

function clientRequestId(): string {
  let suffix = "";
  for (let index = 0; index < 10; index += 1) {
    suffix += CLIENT_REQUEST_ID_ALPHABET[Math.floor(Math.random() * CLIENT_REQUEST_ID_ALPHABET.length)];
  }
  return `creq_${suffix}`;
}

async function startTurn(harness: Harness, session: Session, text: string, requestId: number): Promise<string> {
  const request = clientRequestId();
  harness.sendRequest(requestId, "turn/start", {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    clientRequestId: request,
    input: [{ type: "text", text, mentions: [] }],
    options: session.options,
  });
  const accepted = await harness.waitForResponse(requestId);
  expect(accepted.error).toBeUndefined();
  return request;
}

// --- kimi session journal (timing oracle only, never asserted on) ---

function journalPath(kimiHome: string, providerThreadId: string): string | undefined {
  const root = join(kimiHome, "sessions");
  if (!existsSync(root)) {
    return undefined;
  }
  for (const projectDir of readdirSync(root)) {
    const candidate = join(root, projectDir, providerThreadId, "agents", "main", "wire.jsonl");
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function journalHasTurnOrigin(kimiHome: string, providerThreadId: string, originKind: string): boolean {
  const path = journalPath(kimiHome, providerThreadId);
  if (path === undefined) {
    return false;
  }
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  for (const line of content.split("\n")) {
    if (!line.includes('"turn.prompt"')) {
      continue;
    }
    try {
      const event = JSON.parse(line) as { type?: string; origin?: { kind?: string } };
      if (event.type === "turn.prompt" && event.origin?.kind === originKind) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

async function waitForJournalOrigin(
  kimiHome: string,
  providerThreadId: string,
  originKind: string,
  timeoutMs: number,
  pollMs = 500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (journalHasTurnOrigin(kimiHome, providerThreadId, originKind)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(
    `timed out waiting for a ${originKind} turn in the kimi journal (engine never started it)`,
  );
}

// --- isolated KIMI_CODE_HOME with a once-blocking Stop hook ---

function realKimiHome(): string {
  return process.env.KIMI_CODE_HOME ?? DEFAULT_KIMI_HOME;
}

function setupStopHookHome(): string {
  const home = mkdtempSync(join(tmpdir(), "bb-kimi-hook-home-"));
  const realHome = realKimiHome();
  // The real config.toml can carry a provider api_key, so it is never copied
  // verbatim: secret-bearing lines are stripped and the remaining provider,
  // model and oauth settings are extended with the test hook. Credentials,
  // oauth state and the region marker are symlinked, never copied, so the
  // installed CLI's login keeps working and no secret content is duplicated.
  // On an api_key-only host the sanitized config deliberately fails auth
  // instead of leaking the key into a temp dir.
  const config = sanitizeKimiConfigToml(
    readFileSync(join(realHome, "config.toml"), "utf8"),
  );
  const hookScript = join(home, "stop-hook.cjs");
  writeFileSync(
    hookScript,
    `const fs = require("node:fs");
const path = require("node:path");
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const marker = path.join(process.cwd(), ".bb-stop-hook-fired");
  if (fs.existsSync(marker)) {
    process.exit(0);
  }
  try {
    fs.writeFileSync(marker, "fired\\n");
  } catch {
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      permissionDecision: "deny",
      permissionDecisionReason:
        "Also write a 200-word summary of what you just replied, one sentence per line, then stop.",
    },
  }));
  process.exit(0);
});
`,
  );
  writeFileSync(
    join(home, "config.toml"),
    `${config}\n[[hooks]]\nevent = "Stop"\ncommand = "node ${hookScript}"\ntimeout = 10\n`,
  );
  for (const entry of ["credentials", "oauth", "region"]) {
    const target = join(realHome, entry);
    if (existsSync(target)) {
      symlinkSync(target, join(home, entry));
    }
  }
  isolatedHome = home;
  return home;
}

function printRunEvidence(): void {
  const pluginVersion = (JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version;
  const sdkVersion = (JSON.parse(
    readFileSync(new URL("./node_modules/@get-bb/plugin-sdk/package.json", import.meta.url), "utf8"),
  ) as { version: string }).version;
  console.info(
    `autonomous live run: kimi ${probeKimiVersion()} at ${kimiCommand()}, plugin ${pluginVersion}, SDK ${sdkVersion}`,
  );
}

const BACKGROUND_PROMPT =
  "Use the Agent tool exactly once with run_in_background set to true: launch a background subagent " +
  "with the prompt 'Compute 2+2 and reply with just the number'. Do not wait for it. " +
  "After launching it, reply with exactly: started";

const LONG_NOTIFICATION_SUFFIX =
  " When the background task completes and you are notified, write a 200-word summary of the result," +
  " one sentence per line, before stopping.";

itLive("streams the background-completion notification turn as native bb events", async () => {
  printRunEvidence();
  const { bridge, harness } = await startBridge();
  const session = await startSession(harness);
  const answered = new Set<unknown>();
  try {
    await startTurn(harness, session, BACKGROUND_PROMPT, 3);
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnBoundaries(harness, session.threadId).length >= 1,
      120_000,
      "the launching turn to complete",
    );
    expect(turnBoundaries(harness, session.threadId)[0]).toMatchObject({ status: "completed" });

    // #5447: the engine-started notification turn must reach the editor. On
    // 2.7.3 nothing streams and this wait expires — that failure is the
    // defect evidence, not a test to weaken.
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnOpens(harness, session.threadId).length >= 2,
      180_000,
      "the background-completion notification turn to open (kimi #5447)",
    );
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnBoundaries(harness, session.threadId).length >= 2,
      120_000,
      "the notification turn to close",
    );

    const all = deltas(harness, session.threadId);
    const opens = all
      .map((delta, index) => ({ delta, index }))
      .filter(({ delta }) => delta.kind === "turn.open");
    const notificationDeltas = all.slice(opens[1]!.index);
    expect(
      notificationDeltas.some((delta) => delta.kind === "item.textDelta"),
      `expected assistant text in the notification turn, got ${JSON.stringify(all.map((delta) => delta.kind))}`,
    ).toBe(true);
    expect(turnBoundaries(harness, session.threadId).at(-1)).toMatchObject({ status: "completed" });
    // No duplicate autonomous turns.
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    expect(turnOpens(harness, session.threadId)).toHaveLength(2);
    expect(turnBoundaries(harness, session.threadId)).toHaveLength(2);
    expect(all.some((delta) => delta.kind === "provider.error")).toBe(false);
  } finally {
    await stopSession(harness, session);
  }
}, 360_000);

itLive("never queues a prompt behind an empty successful turn during the notification turn", async () => {
  printRunEvidence();
  const { bridge, harness } = await startBridge();
  const session = await startSession(harness);
  const answered = new Set<unknown>();
  try {
    await startTurn(harness, session, BACKGROUND_PROMPT + LONG_NOTIFICATION_SUFFIX, 3);
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnBoundaries(harness, session.threadId).length >= 1,
      120_000,
      "the launching turn to complete",
    );

    // Timing oracle: the engine journals the notification turn's start even
    // when 2.7.3 does not stream it, so the probe prompt lands inside the
    // engine-side busy window on both versions. The tight poll submits as
    // early as possible — waiting for streamed deltas would risk the window
    // closing first on short turns.
    await waitForJournalOrigin(realKimiHome(), session.providerThreadId, "task", 180_000, 100);
    const probeRequestId = await startTurn(harness, session, "What did the background task compute? Reply with just the number.", 4);

    // The submitted prompt must get its own real answer: on 2.9.0 the engine
    // rejects it with turn.agent_busy, the plugin's shim normalizes the error
    // and the SDK retries until the notification turn ends. On 2.7.3 the
    // prompt is silently queued and the turn ends as an empty success — the
    // assertions below fail there, which is the defect evidence. The busy
    // window itself is asserted from native deltas: the probe's input.accepted
    // must precede the autonomous turn's boundary, and the probe's own turn
    // (not just the last turn) must carry the answer.
    await waitForSettledTurns(bridge, harness, answered, session.threadId, 2, 240_000);

    const all = deltas(harness, session.threadId);
    expectBusyProbeAnswered(assembledEvents(harness, session.threadId), probeRequestId);
    expect(all.filter((delta) => delta.kind === "input.accepted").length).toBeGreaterThanOrEqual(2);
    expect(all.some((delta) => delta.kind === "provider.error")).toBe(false);
  } finally {
    await stopSession(harness, session);
  }
}, 480_000);

itLive("streams the Stop-hook continuation turn as native bb events", async () => {
  printRunEvidence();
  const home = setupStopHookHome();
  const { bridge, harness } = await startBridge();
  const session = await startSession(harness, { extraEnv: { KIMI_CODE_HOME: home } });
  const answered = new Set<unknown>();
  try {
    await startTurn(harness, session, "Reply with exactly: ok", 3);
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnBoundaries(harness, session.threadId).length >= 1,
      120_000,
      "the first turn to complete",
    );

    // #5586: the blocking Stop hook starts a continuation turn
    // (origin system_trigger/stop_hook) that must reach the editor.
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnOpens(harness, session.threadId).length >= 2,
      120_000,
      "the Stop-hook continuation turn to open (kimi #5586)",
    );
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnBoundaries(harness, session.threadId).length >= 2,
      180_000,
      "the continuation turn to close",
    );

    const all = deltas(harness, session.threadId);
    const opens = all
      .map((delta, index) => ({ delta, index }))
      .filter(({ delta }) => delta.kind === "turn.open");
    const continuationDeltas = all.slice(opens[1]!.index);
    expect(
      continuationDeltas.some((delta) => delta.kind === "item.textDelta"),
      `expected assistant text in the continuation turn, got ${JSON.stringify(all.map((delta) => delta.kind))}`,
    ).toBe(true);
    expect(turnBoundaries(harness, session.threadId).at(-1)).toMatchObject({ status: "completed" });
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    expect(turnOpens(harness, session.threadId)).toHaveLength(2);
    expect(turnBoundaries(harness, session.threadId)).toHaveLength(2);
    expect(all.some((delta) => delta.kind === "provider.error")).toBe(false);
  } finally {
    await stopSession(harness, session);
  }
}, 360_000);

itLive("never queues a prompt behind an empty successful turn during the Stop-hook continuation", async () => {
  printRunEvidence();
  const home = setupStopHookHome();
  const { bridge, harness } = await startBridge();
  const session = await startSession(harness, { extraEnv: { KIMI_CODE_HOME: home } });
  const answered = new Set<unknown>();
  try {
    await startTurn(harness, session, "Reply with exactly: ok", 3);
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnBoundaries(harness, session.threadId).length >= 1,
      120_000,
      "the first turn to complete",
    );

    await waitForJournalOrigin(home, session.providerThreadId, "system_trigger", 120_000, 100);
    const probeRequestId = await startTurn(harness, session, "Reply with exactly: again", 4);

    await waitForSettledTurns(bridge, harness, answered, session.threadId, 2, 240_000);

    const all = deltas(harness, session.threadId);
    expectBusyProbeAnswered(assembledEvents(harness, session.threadId), probeRequestId);
    expect(all.some((delta) => delta.kind === "provider.error")).toBe(false);
  } finally {
    await stopSession(harness, session);
  }
}, 480_000);

itLive("streams a scheduled cron_job turn as native bb events", async () => {
  printRunEvidence();
  const { bridge, harness } = await startBridge();
  const session = await startSession(harness);
  const answered = new Set<unknown>();
  try {
    await startTurn(
      harness,
      session,
      "Call the CronCreate tool now with the cron schedule '* * * * *' and the prompt " +
        "'Reply with exactly: cron-fired'. Do not ask for confirmation. After the tool returns, " +
        "reply with exactly: scheduled",
      3,
    );
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnBoundaries(harness, session.threadId).length >= 1,
      120_000,
      "the scheduling turn to complete",
    );

    // #5586: a cron_job turn is engine-started; it must stream like any other
    // turn. Cron fires on minute boundaries, so allow a generous window.
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnOpens(harness, session.threadId).length >= 2,
      200_000,
      "the scheduled cron_job turn to open (kimi #5586)",
    );
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnBoundaries(harness, session.threadId).length >= 2,
      180_000,
      "the cron turn to close",
    );

    const all = deltas(harness, session.threadId);
    const opens = all
      .map((delta, index) => ({ delta, index }))
      .filter(({ delta }) => delta.kind === "turn.open");
    const cronDeltas = all.slice(opens[1]!.index);
    expect(
      cronDeltas.some((delta) => delta.kind === "item.textDelta"),
      `expected assistant text in the cron turn, got ${JSON.stringify(all.map((delta) => delta.kind))}`,
    ).toBe(true);
    // The reply streams in chunks; assemble the agent-message text before
    // checking the scheduled prompt was actually answered.
    const cronAnswer = cronDeltas
      .filter((delta) => delta.kind === "item.textDelta" && delta.channel === "agentMessage")
      .map((delta) => String(delta.text ?? ""))
      .join("");
    expect(cronAnswer).toContain("cron-fired");
    expect(turnBoundaries(harness, session.threadId).at(-1)).toMatchObject({ status: "completed" });
    expect(all.some((delta) => delta.kind === "provider.error")).toBe(false);
  } finally {
    await stopSession(harness, session);
  }
}, 480_000);
