import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  experimental_assembleCapturedThreadEvents as assembleCapturedThreadEvents,
  experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { afterEach, beforeEach, expect, it } from "vitest";

import { kimiCommand, kimiLaunchSpec, probeKimiVersion } from "./kimi-live.harness.js";
import { doubleKimiConfig, startModelDouble } from "./fixtures/openai-model-double.js";

// Live verification of Kimi 2.9.0 turn-progress behaviors through the actual
// plugin, driven by a bounded local OpenAI-compatible model double
// (fixtures/openai-model-double.mjs) so the REAL Kimi engine retry loop, tool
// runtime and ACP wire are exercised without touching the managed account:
//
// - #5357: a persistently failing model request rejects session/prompt with
//   -32603 + data.code "provider.api_error" (probed shape); bb must show a
//   typed provider/error and fail the turn — never the 2.7.3 empty successful
//   turn with the generic "ended the turn without replying" warning.
// - #5417: retry progress streams as assistant-visible text (the SDK
//   advertises no clientCapabilities.session.notices, so Kimi uses the
//   agent_message_chunk fallback); it must appear before the answer.
// - #5525: a running command's cumulative output streams as status-less
//   tool_call_update notifications; the plugin's live-output shim must surface
//   it in bb BEFORE the command completes, without duplicating the final
//   output.
//
// Assertions run on canonical events assembled from the captured thread/delta
// wire through the kit's real delta assembler. Runs only when BB_KIMI_LIVE=1
// is set explicitly; BB_KIMI_COMMAND selects the binary;
// BB_KIMI_HOST_ENTRY=./dist/host.js tests the built artifact. No model tokens
// are spent: the model endpoint is the local double.
const LIVE = process.env.BB_KIMI_LIVE === "1";
const itLive = LIVE ? it : it.skip;

let workspaceDir: string;
let isolatedHome: string | undefined;
let double: Awaited<ReturnType<typeof startModelDouble>> | undefined;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-kimi-progress-live-"));
  isolatedHome = undefined;
  double = undefined;
});

afterEach(async () => {
  rmSync(workspaceDir, { recursive: true, force: true });
  if (isolatedHome !== undefined) {
    rmSync(isolatedHome, { recursive: true, force: true });
  }
  if (double !== undefined) {
    await double.close();
  }
});

type Bridge = (typeof import("./host.js"))["experimental_providerBridge"];
type Harness = ReturnType<typeof createBridgeJsonRpcTestHarness>;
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
    client: { name: "kimi-live-progress", version: "0.1.0" },
    protocolVersion: 2,
  });
  const response = await harness.waitForResponse(1);
  expect(response.error).toBeUndefined();
  return { bridge, harness };
}

// Isolated KIMI_CODE_HOME whose only provider is the local model double; no
// credentials are copied or symlinked (the fake api_key is not a secret), only
// the region marker so the CLI starts exactly as the installed one does.
function setupDoubleHome(baseUrl: string): string {
  const home = mkdtempSync(join(tmpdir(), "bb-kimi-double-home-"));
  writeFileSync(join(home, "config.toml"), doubleKimiConfig(baseUrl));
  const realHome = process.env.KIMI_CODE_HOME ?? join(homedir(), ".kimi-code");
  const region = join(realHome, "region");
  if (existsSync(region)) {
    symlinkSync(region, join(home, "region"));
  }
  isolatedHome = home;
  return home;
}

async function startSession(harness: Harness, home: string): Promise<Session> {
  const sessionOptions = buildSessionOptions({ KIMI_CODE_HOME: home });
  harness.sendRequest(2, "thread/start", {
    threadId: `thr_progress_live_${process.pid}`,
    cwd: workspaceDir,
    instructionMode: "replace",
    options: sessionOptions,
  });
  const response = await harness.waitForResponse(2);
  expect(response.error).toBeUndefined();
  const { providerThreadId } = response.result as { providerThreadId: string };
  return {
    threadId: `thr_progress_live_${process.pid}`,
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

function turnCompletions(harness: Harness, threadId: string): BridgeEvent[] {
  return events(harness, threadId).filter((event) => event.type === "turn/completed");
}

function providerErrors(harness: Harness, threadId: string): BridgeEvent[] {
  return events(harness, threadId).filter((event) => event.type === "provider/error");
}

function emptySuccessWarnings(harness: Harness, threadId: string): BridgeEvent[] {
  return events(harness, threadId).filter(
    (event) =>
      event.type === "provider/warning" &&
      JSON.stringify(event).includes("ended the turn without replying"),
  );
}

function streamedAgentText(harness: Harness, threadId: string): string {
  return events(harness, threadId)
    .filter((event) => event.type === "item/agentMessage/delta")
    .map((event) => String(event.delta ?? ""))
    .join("");
}

// Model requests that carried the user prompt (excludes any out-of-turn
// request the engine might make, e.g. title generation).
function promptRequests(promptText: string): number {
  return (double?.requests ?? []).filter((request) =>
    JSON.stringify(request.body).includes(promptText),
  ).length;
}

function printRunEvidence(): void {
  const pluginVersion = (JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version;
  const sdkVersion = (JSON.parse(
    readFileSync(new URL("./node_modules/@get-bb/plugin-sdk/package.json", import.meta.url), "utf8"),
  ) as { version: string }).version;
  console.info(
    `progress live run: kimi ${probeKimiVersion()} at ${kimiCommand()}, plugin ${pluginVersion}, SDK ${sdkVersion}`,
  );
}

const SERVICE_MESSAGE = "The example service is not ready yet.";

itLive("shows retry progress in the turn before the recovered answer", async () => {
  printRunEvidence();
  double = await startModelDouble([
    { kind: "httpError", status: 503, message: SERVICE_MESSAGE, retryAfterSeconds: 1 },
    { kind: "httpError", status: 503, message: SERVICE_MESSAGE, retryAfterSeconds: 1 },
    { kind: "text", text: "Recovered." },
  ]);
  const home = setupDoubleHome(double.baseUrl);
  const { bridge, harness } = await startBridge();
  const session = await startSession(harness, home);
  const answered = new Set<unknown>();
  try {
    await startTurn(harness, session, "Trigger retries.", 3);
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnCompletions(harness, session.threadId).length >= 1,
      120_000,
      "the retried turn to complete",
    );

    expect(turnCompletions(harness, session.threadId).at(-1)).toMatchObject({ status: "completed" });
    expect(providerErrors(harness, session.threadId)).toHaveLength(0);
    expect(emptySuccessWarnings(harness, session.threadId)).toHaveLength(0);

    // #5417: the retrying state was visibly active inside the turn, before
    // the recovered answer, and the turn then produced real output.
    const text = streamedAgentText(harness, session.threadId);
    const retryIndex = text.indexOf("Model request failed; retrying (attempt 2)");
    const answerIndex = text.indexOf("Recovered.");
    expect(retryIndex, `expected visible retry progress, got ${JSON.stringify(text)}`).toBeGreaterThanOrEqual(0);
    expect(text).toContain("503");
    expect(text).toContain(SERVICE_MESSAGE);
    expect(answerIndex).toBeGreaterThanOrEqual(0);
    expect(retryIndex).toBeLessThan(answerIndex);

    // The engine really retried: initial attempt plus two retries.
    expect(promptRequests("Trigger retries.")).toBe(3);
  } finally {
    await stopSession(harness, session);
  }
}, 240_000);

itLive("surfaces a persistently failing model request as a typed error, never an empty success", async () => {
  printRunEvidence();
  double = await startModelDouble([
    { kind: "httpError", status: 503, message: SERVICE_MESSAGE, retryAfterSeconds: 1 },
  ]);
  const home = setupDoubleHome(double.baseUrl);
  const { bridge, harness } = await startBridge();
  const session = await startSession(harness, home);
  const answered = new Set<unknown>();
  try {
    await startTurn(harness, session, "Trigger the failure.", 3);
    await waitFor(
      bridge,
      harness,
      answered,
      () => providerErrors(harness, session.threadId).length >= 1,
      180_000,
      "the typed provider error (kimi #5357)",
    );
    await waitFor(
      bridge,
      harness,
      answered,
      () => turnCompletions(harness, session.threadId).length >= 1,
      60_000,
      "the failed turn to settle",
    );

    // #5357: the failure is a visible typed error carrying Kimi's real
    // reason, and the turn is failed — not an empty success.
    const errors = providerErrors(harness, session.threadId);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ scope: expect.objectContaining({ kind: "turn" }) });
    expect(JSON.stringify(errors[0])).toContain(SERVICE_MESSAGE);
    const completions = turnCompletions(harness, session.threadId);
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({ status: "failed" });
    expect(emptySuccessWarnings(harness, session.threadId)).toHaveLength(0);

    // The engine exhausted its bounded attempts against the double.
    expect(promptRequests("Trigger the failure.")).toBe(3);
  } finally {
    await stopSession(harness, session);
  }
}, 300_000);

itLive("streams a running command's output before completion without duplicating it", async () => {
  printRunEvidence();
  double = await startModelDouble([
    { kind: "toolCall", name: "Bash", arguments: { command: "printf 'ready\\n'; sleep 5" } },
    { kind: "text", text: "The command finished." },
  ]);
  const home = setupDoubleHome(double.baseUrl);
  const { bridge, harness } = await startBridge();
  const session = await startSession(harness, home);
  const answered = new Set<unknown>();
  try {
    await startTurn(harness, session, "Run the slow command.", 3);

    // #5525: the live snapshot must arrive while the command is still running
    // — i.e. before the tool result goes back to the model (the double has
    // seen only the first request at that point).
    let requestsAtFirstOutput: number | undefined;
    await waitFor(
      bridge,
      harness,
      answered,
      () => {
        const seen = events(harness, session.threadId).some(
          (event) => event.type === "item/commandExecution/outputDelta",
        );
        if (seen && requestsAtFirstOutput === undefined) {
          requestsAtFirstOutput = double?.requests.length ?? 0;
        }
        return seen;
      },
      120_000,
      "live command output before the command completes (kimi #5525)",
    );
    expect(requestsAtFirstOutput).toBe(1);

    await waitFor(
      bridge,
      harness,
      answered,
      () => turnCompletions(harness, session.threadId).length >= 1,
      120_000,
      "the command turn to complete",
    );

    const all = events(harness, session.threadId);
    expect(turnCompletions(harness, session.threadId).at(-1)).toMatchObject({ status: "completed" });
    expect(providerErrors(harness, session.threadId)).toHaveLength(0);

    // No duplication: the streamed deltas concatenate to the final output,
    // which the completed command item carries exactly once.
    const streamed = all
      .filter((event) => event.type === "item/commandExecution/outputDelta")
      .map((event) => String(event.delta ?? ""))
      .join("");
    expect(streamed).toBe("ready\n");
    const completion = all.find(
      (event) =>
        event.type === "item/completed" &&
        (event.item as { type?: string } | undefined)?.type === "commandExecution",
    ) as { item?: { aggregatedOutput?: string } } | undefined;
    expect(completion?.item?.aggregatedOutput).toBe("ready\n");

    // Fixture recording: BB_KIMI_FIXTURE_RECORD=<path> dumps the bridge's
    // outbound notifications as ndjson (workspace path and session id
    // redacted) for the committed replay fixture in fixtures-progress.test.ts.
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
}, 240_000);
