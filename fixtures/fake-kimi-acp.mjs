// Minimal ACP agent double for busy-response regression tests. It speaks just
// enough of the agent side of ACP (initialize, session/new, session/prompt,
// session/cancel) to drive the real SDK bridge in-process, and reproduces the
// exact Kimi 2.7.3 busy rejection probed on the live wire:
//   { code: -32600, message: "Invalid request: another turn is already in
//     progress", data: { code: "turn.agent_busy" } }
//
// Modes (FAKE_KIMI_MODE):
//   busy-then-ok   first FAKE_KIMI_BUSY_COUNT prompts are rejected busy, then
//                  prompts answer with one agent_message_chunk + end_turn
//   always-busy    every prompt is rejected busy
//   end-turn-empty every prompt answers a bare end_turn with zero updates
//   agent-turn     like busy-then-ok, but after the first successful prompt
//                  the fake starts an engine-side turn on its own (Kimi 2.9.0
//                  behavior from PRs #5447/#5586): FAKE_KIMI_NOTIFY_DELAY_MS
//                  after that prompt's end_turn it streams
//                  FAKE_KIMI_NOTIFY_TEXT as session/update chunks with no
//                  prompt in flight, and for FAKE_KIMI_NOTIFY_WINDOW_MS any
//                  prompt is rejected with the same busy error Kimi returns
//                  while an agent-started turn runs
//   fs-write-merged
//                  the prompt turn opens a native edit tool_call (kind "edit",
//                  locations [FAKE_KIMI_FS_WRITE_PATH]) and then delegates the
//                  write via an fs/write_text_file request for the same path —
//                  the shape Kimi produces for an in-turn edit; the prompt
//                  settles after the client answers the write
//   fs-write-unmatched
//                  the prompt answers with one chunk + end_turn, then
//                  FAKE_KIMI_FS_WRITE_DELAY_MS later the fake sends
//                  fs/write_text_file with no prompt in flight and no
//                  preceding session/update — the autonomous write Kimi 2.7.3
//                  produced for hidden background turns (bb thread
//                  thr_n2k3j2q4y9: 41 thread-scoped acp/fs/write
//                  provider/unhandled events)
//
// Every session/prompt appends one line to FAKE_KIMI_PROMPT_LOG (when set) so
// tests can count how many prompts actually reached the agent. Every
// fs/write_text_file response (result or error) appends one JSON line to
// FAKE_KIMI_FS_WRITE_LOG (when set) so tests can assert the client's answer.
import { appendFileSync } from "node:fs";

const BUSY_ERROR = {
  code: -32600,
  message: "Invalid request: another turn is already in progress",
  data: { code: "turn.agent_busy" },
};

const mode = process.env.FAKE_KIMI_MODE ?? "busy-then-ok";
const busyCount = Number.parseInt(process.env.FAKE_KIMI_BUSY_COUNT ?? "0", 10);
const promptLog = process.env.FAKE_KIMI_PROMPT_LOG;
const notifyDelayMs = Number.parseInt(process.env.FAKE_KIMI_NOTIFY_DELAY_MS ?? "250", 10);
const notifyWindowMs = Number.parseInt(process.env.FAKE_KIMI_NOTIFY_WINDOW_MS ?? "1500", 10);
const notifyText = process.env.FAKE_KIMI_NOTIFY_TEXT ?? "Background task finished: 4";
const fsWriteDelayMs = Number.parseInt(process.env.FAKE_KIMI_FS_WRITE_DELAY_MS ?? "250", 10);
const fsWritePath = process.env.FAKE_KIMI_FS_WRITE_PATH ?? "";
const fsWriteContent = process.env.FAKE_KIMI_FS_WRITE_CONTENT ?? "written by fake kimi\n";
const fsWriteLog = process.env.FAKE_KIMI_FS_WRITE_LOG;
const sessionId = "fake-kimi-session-1";

let promptCount = 0;
let buffer = "";
let agentTurnBusyUntil = 0;
let agentTurnScheduled = false;
let fsWriteCounter = 0;
const pendingFsWrites = new Map();
let pendingPromptId;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function recordPrompt() {
  promptCount += 1;
  if (promptLog) {
    appendFileSync(promptLog, `prompt ${promptCount}\n`);
  }
}

function sendChunk(text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
}

function scheduleAgentTurn() {
  if (agentTurnScheduled) {
    return;
  }
  agentTurnScheduled = true;
  setTimeout(() => {
    agentTurnBusyUntil = Date.now() + notifyWindowMs;
    sendChunk(notifyText);
  }, notifyDelayMs);
}

function sendFsWrite(path, content) {
  fsWriteCounter += 1;
  const id = `fs-write-${fsWriteCounter}`;
  pendingFsWrites.set(id, path);
  send({
    jsonrpc: "2.0",
    id,
    method: "fs/write_text_file",
    params: { sessionId, path, content },
  });
  return id;
}

function sendToolCallUpdate(update) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function handleFsWriteResponse(message) {
  const id = String(message.id);
  const path = pendingFsWrites.get(id);
  if (path === undefined) {
    return false;
  }
  pendingFsWrites.delete(id);
  if (fsWriteLog) {
    appendFileSync(
      fsWriteLog,
      `${JSON.stringify({
        id,
        path,
        result: message.result ?? null,
        error: message.error ?? null,
      })}\n`,
    );
  }
  if (mode === "fs-write-merged") {
    const failed = message.error !== undefined && message.error !== null;
    sendToolCallUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "edit-1",
      status: failed ? "failed" : "completed",
    });
    sendChunk("ok from fake kimi");
    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });
    pendingPromptId = undefined;
  }
  return true;
}

function handlePrompt(request) {
  recordPrompt();
  if (mode === "always-busy" || (mode === "busy-then-ok" && promptCount <= busyCount)) {
    send({ jsonrpc: "2.0", id: request.id, error: BUSY_ERROR });
    return;
  }
  if (mode === "end-turn-empty") {
    send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (mode === "agent-turn" && Date.now() < agentTurnBusyUntil) {
    send({ jsonrpc: "2.0", id: request.id, error: BUSY_ERROR });
    return;
  }
  if (mode === "fs-write-merged") {
    pendingPromptId = request.id;
    sendToolCallUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "edit-1",
      title: "Edit file",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: fsWritePath }],
      rawInput: { path: fsWritePath },
    });
    sendFsWrite(fsWritePath, fsWriteContent);
    return;
  }
  sendChunk("ok from fake kimi");
  send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
  if (mode === "agent-turn") {
    scheduleAgentTurn();
  }
  if (mode === "fs-write-unmatched") {
    setTimeout(() => {
      sendFsWrite(fsWritePath, fsWriteContent);
    }, fsWriteDelayMs);
  }
}

function handleRequest(request) {
  switch (request.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            promptCapabilities: {},
            mcpCapabilities: {},
            sessionCapabilities: {},
          },
          agentInfo: { name: "fake-kimi", title: "Fake Kimi", version: "0.0.0" },
          authMethods: [],
        },
      });
      return;
    case "session/new":
      send({ jsonrpc: "2.0", id: request.id, result: { sessionId } });
      return;
    case "session/prompt":
      handlePrompt(request);
      return;
    default:
      send({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: `fake kimi does not implement ${request.method}` },
      });
  }
}

function handleLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof message !== "object" || message === null) {
    return;
  }
  if (typeof message.method === "string" && message.id !== undefined && message.id !== null) {
    handleRequest(message);
    return;
  }
  if (typeof message.method !== "string" && message.id !== undefined && message.id !== null) {
    handleFsWriteResponse(message);
  }
  // Notifications (session/cancel, initialized, ...) need no reply: prompts in
  // every mode settle synchronously, so there is never an in-flight prompt to
  // cancel.
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line !== "") {
      handleLine(line);
    }
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});
