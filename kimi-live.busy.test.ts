import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { KIMI_WIRE_SHIM_PROGRAM } from "./src/wire-shim.js";
import { kimiCommand, probeKimiVersion } from "./kimi-live.harness.js";

// Live coverage for the Kimi busy contract against a real `kimi acp`. ACP
// serializes prompts per session, so the busy rejection is provoked
// deterministically: prompt #2 is written while prompt #1 is still in flight.
// The first test pins the upstream wire contract (-32600 +
// data.code "turn.agent_busy", retained by Kimi PR #5447); the second runs
// the same probe through the plugin's consolidated wire shim (busy transform
// on) and pins the translated session_busy shape the SDK retries on. Spends a
// few model tokens, so it runs only when BB_KIMI_LIVE=1 is set explicitly.
const LIVE = process.env.BB_KIMI_LIVE === "1";
const itLive = LIVE ? it : it.skip;

const SLOW_PROMPT =
  "Write a 400-line poem about recursion, one numbered line at a time. Do not use any tools.";

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-kimi-busy-live-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

interface AcpResponse {
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

function startAcpChild(command: string, args: string[]): {
  child: ChildProcessWithoutNullStreams;
  respond: (id: number, timeoutMs?: number) => Promise<AcpResponse>;
  send: (message: Record<string, unknown>) => void;
} {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  const responses = new Map<number, AcpResponse>();
  const waiters = new Map<number, (response: AcpResponse) => void>();
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (line === "") continue;
      let message: { id?: unknown; method?: unknown };
      try {
        message = JSON.parse(line) as { id?: unknown; method?: unknown };
      } catch {
        continue;
      }
      if (typeof message.id !== "number" || typeof message.method === "string") continue;
      const response = message as AcpResponse;
      responses.set(response.id, response);
      waiters.get(response.id)?.(response);
      waiters.delete(response.id);
    }
  });
  return {
    child,
    send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    respond(id, timeoutMs = 120_000) {
      const known = responses.get(id);
      if (known) return Promise.resolve(known);
      return new Promise<AcpResponse>((resolveResponse, rejectResponse) => {
        const timer = setTimeout(
          () => rejectResponse(new Error(`timed out waiting for ACP response ${id}`)),
          timeoutMs,
        );
        waiters.set(id, (response) => {
          clearTimeout(timer);
          resolveResponse(response);
        });
      });
    },
  };
}

async function openSession(acp: ReturnType<typeof startAcpChild>): Promise<string> {
  acp.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientInfo: { name: "bb-kimi-busy-live", version: "0.0.0" },
      clientCapabilities: {},
    },
  });
  const initialize = await acp.respond(1);
  expect(initialize.error).toBeUndefined();
  acp.send({
    jsonrpc: "2.0",
    id: 2,
    method: "session/new",
    params: { cwd: workspaceDir, mcpServers: [] },
  });
  const session = await acp.respond(2);
  expect(session.error).toBeUndefined();
  return (session.result as { sessionId: string }).sessionId;
}

function sendConcurrentPrompts(acp: ReturnType<typeof startAcpChild>, sessionId: string): void {
  acp.send({
    jsonrpc: "2.0",
    id: 3,
    method: "session/prompt",
    params: {
      sessionId,
      prompt: [{ type: "text", text: SLOW_PROMPT }],
    },
  });
  // Prompt #1 stays in flight for many seconds; #2 lands inside its busy
  // window and is rejected without being queued.
  acp.send({
    jsonrpc: "2.0",
    id: 4,
    method: "session/prompt",
    params: {
      sessionId,
      prompt: [{ type: "text", text: "Say hi" }],
    },
  });
}

itLive("kimi rejects a concurrent prompt with the exact -32600 turn.agent_busy contract", async () => {
  console.info(`busy live probe against kimi ${probeKimiVersion()} at ${kimiCommand()}`);
  const acp = startAcpChild(kimiCommand(), ["acp"]);
  try {
    const sessionId = await openSession(acp);
    sendConcurrentPrompts(acp, sessionId);

    const rejected = await acp.respond(4);
    expect(
      rejected.error,
      `expected an explicit busy rejection, got ${JSON.stringify(rejected)}`,
    ).toBeDefined();
    expect(rejected.error?.code).toBe(-32600);
    expect(rejected.error?.data?.code).toBe("turn.agent_busy");
    expect(rejected.error?.message).toContain("another turn is already in progress");

    // The running turn is undisturbed by the rejection. A 400-line poem at
    // max thinking effort can take minutes; the contract under test is the
    // rejection above, not generation latency.
    const finished = await acp.respond(3, 300_000);
    expect(finished.error).toBeUndefined();
    expect(finished.result?.stopReason).toBe("end_turn");
  } finally {
    acp.child.kill("SIGTERM");
  }
}, 360_000);

itLive("the wire shim translates the live rejection to session_busy and keeps the wire intact", async () => {
  const acp = startAcpChild(process.execPath, [
    "-e",
    KIMI_WIRE_SHIM_PROGRAM,
    "--",
    "busy=1,fs-write=1,live-output=1",
    kimiCommand(),
    "acp",
  ]);
  try {
    const sessionId = await openSession(acp);
    sendConcurrentPrompts(acp, sessionId);

    const rejected = await acp.respond(4);
    expect(
      rejected.error,
      `expected a translated busy rejection, got ${JSON.stringify(rejected)}`,
    ).toBeDefined();
    expect(rejected.error?.code).toBe(-32003);
    expect(rejected.error?.data?.reason).toBe("session_busy");
    expect(rejected.error?.data?.code).toBe("turn.agent_busy");
    expect(rejected.error?.message).toContain("another turn is already in progress");

    const finished = await acp.respond(3, 300_000);
    expect(finished.error).toBeUndefined();
    expect(finished.result?.stopReason).toBe("end_turn");
  } finally {
    acp.child.kill("SIGTERM");
  }
}, 360_000);
