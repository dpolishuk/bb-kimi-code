// Kimi delegates file writes to the bb client over ACP `fs/write_text_file`.
// The pinned SDK (0.6.138) performs the write and emits `acp/fs/write`, which
// its translator turns into an `item.close` fileChange — but only an open turn
// can hold it: the SDK opens agent turns for session/update activity,
// permission requests and elicitations, never for fs/write requests
// (provider-bridge-acp-next.js handleFsWriteTextFile). An autonomous write —
// a background subagent's edit on Kimi 2.9.0, any write on 2.7.3 where the
// tool_call updates are filtered — therefore arrives with no open turn and the
// assembler downgrades it to a thread-scoped `provider/unhandled`
// (provider-bridge-testing.js pushNoTurnFallback): bb thread thr_n2k3j2q4y9
// showed 41 such events while the files were really written. No published SDK
// exposes a turn-attribution hook for client-side writes, so the plugin
// normalizes the wire at its own process boundary: this shim tracks prompts
// and native edit tool calls from the agent's session/update stream, and when
// an fs/write_text_file would arrive turn-less it prepends a synthesized edit
// tool_call carrying the real path. The SDK opens a bounded agent turn for it
// (5s quiet window), the real write merges into that call through the SDK's
// own mergeFsWriteIntoOpenToolCall (no duplicate, real oldText/newText), and
// the shim closes the call with the write's actual outcome, so failed writes
// surface as failed fileChanges. Writes during a prompt turn or matching a
// native edit call pass through untouched; everything else is byte-identical.

import { routeKimiLaunchesThroughProgram } from "./launch-shim.js";

type BridgeLike = {
  handleLine: (line: string) => void;
};

interface FsWriteShimOptions {
  enabled?: boolean;
}

// Plain-JS CommonJS program executed as `node -e <program> -- <command>
// <args...>`. Self-contained on purpose: enrolled hosts receive only the
// bundled host artifact, so the shim cannot import plugin files; argv carries
// the original launch command. Kept free of backticks and `${` so it can live
// in a String.raw template.
export const KIMI_FS_WRITE_SHIM_PROGRAM = String.raw`
"use strict";
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const path = require("node:path");

const argv = process.argv.slice(1);
if (argv[0] === "--") argv.shift();
const command = argv[0];
const commandArgs = argv.slice(1);
if (!command) {
  process.stderr.write("bb-kimi fs-write shim: no agent command given\n");
  process.exit(2);
}

const child = spawn(command, commandArgs, {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});

child.on("error", (error) => {
  process.stderr.write("bb-kimi fs-write shim: cannot run " + command + ": " + error.message + "\n");
  process.exit(1);
});
process.stdout.on("error", () => {
  try { child.kill("SIGTERM"); } catch (killError) {}
  process.exit(1);
});

const TERMINAL_STATUSES = { completed: true, failed: true, cancelled: true };

let sessionCwd;
let loading = false;
let loadRequestId;
let promptsInFlight = 0;
const pendingPromptIds = new Set();
const openEditCalls = new Map();
const pendingWrites = new Map();
let writeCounter = 0;

function resolveAgainstCwd(value) {
  return path.resolve(sessionCwd === undefined ? "." : sessionCwd, value);
}

function updatePaths(update) {
  const locations = update.locations;
  if (!Array.isArray(locations)) return [];
  const paths = [];
  for (const location of locations) {
    if (location && typeof location.path === "string") {
      paths.push(resolveAgainstCwd(location.path));
    }
  }
  return paths;
}

function isEditCall(update) {
  if (update.kind === "edit" || update.kind === "delete") return true;
  const content = update.content;
  if (Array.isArray(content)) {
    for (const entry of content) {
      if (entry && entry.type === "diff") return true;
    }
  }
  return false;
}

// Mirrors the SDK translator: a call counts for merging only when it opened
// as a fileChange (kind edit/delete or diff content) and has not closed.
// Replayed history during session/load is not tracked, matching the SDK.
function trackToolCall(update) {
  if (loading) return;
  const id = update.toolCallId;
  if (typeof id !== "string") return;
  if (TERMINAL_STATUSES[update.status] === true) {
    openEditCalls.delete(id);
    return;
  }
  const existing = openEditCalls.get(id);
  if (existing !== undefined) {
    const paths = updatePaths(update);
    if (paths.length > 0) existing.paths = paths;
    return;
  }
  if (update.sessionUpdate === "tool_call" && isEditCall(update)) {
    openEditCalls.set(id, { paths: updatePaths(update) });
  }
}

// Mirrors the SDK mergeFsWriteIntoOpenToolCall matching: the write merges
// when exactly one open edit call carries the path, or none carries paths and
// exactly one is path-pending.
function nativeEditCallWouldMerge(writePath) {
  const resolved = resolveAgainstCwd(writePath);
  let exact = 0;
  let pathPending = 0;
  for (const call of openEditCalls.values()) {
    if (call.paths.indexOf(resolved) !== -1) {
      exact += 1;
    } else if (call.paths.length === 0) {
      pathPending += 1;
    }
  }
  return exact === 1 || (exact === 0 && pathPending === 1);
}

function sessionUpdateLine(sessionId, update) {
  return JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function writeStdout(line) {
  if (!process.stdout.write(line + "\n")) {
    child.stdout.pause();
    process.stdout.once("drain", () => child.stdout.resume());
  }
}

// Agent -> client lines: track prompt settlement and native edit calls; wrap
// a turn-less fs/write_text_file in a synthesized edit tool_call so the SDK
// opens a bounded agent turn and merges the write into a native fileChange.
function translateAgentLine(line) {
  let message;
  try { message = JSON.parse(line); } catch (parseError) { return [line]; }
  if (message === null || typeof message !== "object") return [line];
  if (typeof message.method !== "string") {
    if (message.id !== undefined && message.id !== null) {
      const id = String(message.id);
      if (pendingPromptIds.delete(id)) {
        promptsInFlight = Math.max(0, promptsInFlight - 1);
      }
      if (loading && id === loadRequestId) {
        loading = false;
        loadRequestId = undefined;
      }
    }
    return [line];
  }
  if (message.method === "session/update") {
    const params = message.params;
    const update = params !== null && typeof params === "object" ? params.update : undefined;
    if (update !== null && typeof update === "object") {
      trackToolCall(update);
    }
    return [line];
  }
  if (message.method === "fs/write_text_file" && message.id !== undefined && message.id !== null) {
    const params = message.params;
    if (
      promptsInFlight === 0 &&
      params !== null &&
      typeof params === "object" &&
      typeof params.path === "string" &&
      typeof params.sessionId === "string" &&
      !nativeEditCallWouldMerge(params.path)
    ) {
      writeCounter += 1;
      const toolCallId = "bb-fswrite-" + writeCounter;
      pendingWrites.set(String(message.id), { toolCallId, sessionId: params.sessionId });
      return [
        sessionUpdateLine(params.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId,
          title: params.path,
          kind: "edit",
          status: "in_progress",
          locations: [{ path: params.path }],
        }),
        line,
      ];
    }
  }
  return [line];
}

// Client -> agent lines: track prompts, session cwd and loads; when the
// client answers a wrapped write, close the synthesized call with the real
// outcome before forwarding the answer to the agent.
function handleClientLine(line) {
  let message;
  try { message = JSON.parse(line); } catch (parseError) { return; }
  if (message === null || typeof message !== "object") return;
  if (typeof message.method === "string") {
    if (message.method === "session/prompt" && message.id !== undefined && message.id !== null) {
      pendingPromptIds.add(String(message.id));
      promptsInFlight += 1;
      return;
    }
    if (message.method === "session/new" || message.method === "session/load") {
      openEditCalls.clear();
      const params = message.params;
      if (params !== null && typeof params === "object" && typeof params.cwd === "string") {
        sessionCwd = params.cwd;
      }
      if (message.method === "session/load" && message.id !== undefined && message.id !== null) {
        loading = true;
        loadRequestId = String(message.id);
      }
    }
    return;
  }
  if (message.id !== undefined && message.id !== null) {
    const pending = pendingWrites.get(String(message.id));
    if (pending !== undefined) {
      pendingWrites.delete(String(message.id));
      const failed = message.error !== undefined && message.error !== null;
      writeStdout(sessionUpdateLine(pending.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: pending.toolCallId,
        status: failed ? "failed" : "completed",
      }));
    }
  }
}

function pumpLines(stream, onLine) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  stream.on("data", (chunk) => {
    pending += decoder.write(chunk);
    let index = pending.indexOf("\n");
    while (index !== -1) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      onLine(line);
      index = pending.indexOf("\n");
    }
  });
  return () => {
    pending += decoder.end();
    const rest = pending;
    pending = "";
    if (rest !== "") {
      onLine(rest);
    }
  };
}

const flushAgent = pumpLines(child.stdout, (line) => {
  for (const out of translateAgentLine(line)) {
    writeStdout(out);
  }
});

pumpLines(process.stdin, (line) => {
  handleClientLine(line);
  if (!child.stdin.write(line + "\n")) {
    process.stdin.pause();
    child.stdin.once("drain", () => process.stdin.resume());
  }
});
process.stdin.on("end", () => {
  try { child.stdin.end(); } catch (endError) {}
});
child.stdin.on("error", () => {});

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    try { child.kill(signal); } catch (killError) {}
  });
}

child.on("close", (code, signal) => {
  flushAgent();
  const fallback = setTimeout(() => process.exit(code === null ? 1 : code), 1000);
  process.stdout.write("", () => {
    clearTimeout(fallback);
    if (signal) {
      process.removeAllListeners(signal);
      try { process.kill(process.pid, signal); return; } catch (killError) {}
      process.exit(1);
    }
    process.exit(code === null ? 0 : code);
  });
});
`;

export function routeKimiLaunchesThroughFsWriteShim<B extends BridgeLike>(
  bridge: B,
  options: FsWriteShimOptions = {},
): B {
  return routeKimiLaunchesThroughProgram(bridge, KIMI_FS_WRITE_SHIM_PROGRAM, options);
}