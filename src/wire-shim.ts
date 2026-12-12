// Kimi wire normalizer: one self-contained `node -e` process per session that
// replaces the three nested shims (busy, fs-write, live-output — see
// knowledge/log.md 2026-12-05 entries for the incident history). The pinned
// SDK (0.6.138) needs three wire shapes normalized at the plugin's process
// boundary, applied here in a fixed internal order per agent line:
//
//   1. live-output (#5525): a running command's cumulative output arrives as a
//      status-less tool_call_update with a text content part; the SDK only
//      surfaces it when the update says "in_progress", so the transform adds
//      exactly that status. Synthesized fs-write lines always carry a status,
//      so this transform can never fire on them.
//   2. fs-write (turn-less writes): an autonomous fs/write_text_file (a
//      background subagent's edit) arrives with no open turn, which the SDK
//      downgrades to thread-scoped provider/unhandled even though the file was
//      written. When no prompt is in flight and no native edit call would
//      merge, the transform prepends a synthesized edit tool_call carrying the
//      real path; the SDK opens a bounded agent turn and merges the write into
//      a native fileChange, and the transform closes the synthesized call with
//      the write's real outcome, so failed writes surface as failed
//      fileChanges.
//   3. busy (turn.agent_busy): kimi rejects a prompt on a busy session with
//      -32600 + data.code "turn.agent_busy", which the pinned SDK does not
//      retry (it only retries -32003 session_busy). The transform rewrites
//      exactly that error shape so the SDK's bounded busy wait/retry applies.
//
// Client->agent lines only feed the fs-write state tracking (prompts, session
// cwd, loads, write answers) before being forwarded. Every other byte passes
// through unchanged. The child agent's stderr is drained and forwarded (an
// undrained pipe deadlocks the agent once it fills the 64 KiB pipe buffer).
//
// The launch spec becomes `node -e <program> -- <flags> <command> <args...>`,
// where <flags> (`busy=1,fs-write=1,live-output=1`) carries the three
// independent kill switches (BB_KIMI_BUSY_SHIM / BB_KIMI_FS_WRITE_SHIM /
// BB_KIMI_LIVE_OUTPUT_SHIM, read in host.ts) so a disabled transform is
// skipped inside the single program. The inner spawn is a raw
// child_process.spawn because this self-contained program cannot import the
// host SDK on enrolled hosts — the narrow, evidence-backed exception to the
// portable-process rule is recorded in AGENTS.md and
// knowledge/decisions/wire-shim-inner-spawn.md.

import { routeKimiLaunchesThroughProgram } from "./launch-shim.js";

type BridgeLike = {
  handleLine: (line: string) => void;
};

export interface WireShimOptions {
  busy?: boolean;
  fsWrite?: boolean;
  liveOutput?: boolean;
}

// Plain-JS CommonJS program executed as `node -e <program> -- <flags>
// <command> <args...>`. Self-contained on purpose: enrolled hosts receive only
// the bundled host artifact, so the shim cannot import plugin files; argv
// carries the original launch command. Kept free of backticks and `${` so it
// can live in a String.raw template.
export const KIMI_WIRE_SHIM_PROGRAM = String.raw`
"use strict";
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const path = require("node:path");

const argv = process.argv.slice(1);
if (argv[0] === "--") argv.shift();

// Per-transform kill switches travel as one static argv token so the agent
// child's env stays untouched. A missing token means all transforms on.
const FLAGS_TOKEN = /^(?:busy|fs-write|live-output)=[01](?:,(?:busy|fs-write|live-output)=[01])*$/;
const transforms = { "busy": true, "fs-write": true, "live-output": true };
if (argv.length > 0 && FLAGS_TOKEN.test(argv[0])) {
  for (const pair of argv[0].split(",")) {
    const eq = pair.indexOf("=");
    transforms[pair.slice(0, eq)] = pair.slice(eq + 1) === "1";
  }
  argv.shift();
}

const command = argv[0];
const commandArgs = argv.slice(1);
if (!command) {
  process.stderr.write("bb-kimi wire shim: no agent command given\n");
  process.exit(2);
}

const child = spawn(command, commandArgs, {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});

child.on("error", (error) => {
  process.stderr.write("bb-kimi wire shim: cannot run " + command + ": " + error.message + "\n");
  process.exit(1);
});
process.stdout.on("error", () => {
  try { child.kill("SIGTERM"); } catch (killError) {}
  process.exit(1);
});

// --- Transform 1: live output (Kimi 2.9.0 #5525) -------------------------
// The SDK takes its command.outputSnapshot branch only when the update itself
// carries status "in_progress"; Kimi streams the cumulative output with no
// status. Add it to exactly that shape.
function hasTextContent(content) {
  for (const part of content) {
    if (
      part !== null &&
      typeof part === "object" &&
      part.type === "content" &&
      part.content !== null &&
      typeof part.content === "object" &&
      part.content.type === "text" &&
      typeof part.content.text === "string"
    ) {
      return true;
    }
  }
  return false;
}

function translateLiveOutput(line) {
  if (line.indexOf("tool_call_update") === -1) return line;
  let message;
  try { message = JSON.parse(line); } catch (parseError) { return line; }
  if (message === null || typeof message !== "object") return line;
  if (message.method !== "session/update") return line;
  const params = message.params;
  if (params === null || typeof params !== "object") return line;
  const update = params.update;
  if (update === null || typeof update !== "object") return line;
  if (update.sessionUpdate !== "tool_call_update") return line;
  if (update.status !== undefined) return line;
  if (!Array.isArray(update.content) || !hasTextContent(update.content)) return line;
  update.status = "in_progress";
  return JSON.stringify(message);
}

// --- Transform 2: turn-less fs/write_text_file attribution ---------------
// Mirrors the SDK translator's merge rules so a write that would arrive
// turn-less gets a synthesized edit tool_call the SDK can open a bounded
// agent turn for; the write then merges through the SDK's own
// mergeFsWriteIntoOpenToolCall.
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

// Agent -> client lines after the live-output transform: track prompt
// settlement and native edit calls; wrap a turn-less fs/write_text_file in a
// synthesized edit tool_call so the SDK opens a bounded agent turn and merges
// the write into a native fileChange.
function translateAgentFsWrite(line) {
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

// --- Transform 3: busy rejection (turn.agent_busy) ------------------------
// Kimi's acp-server rejects a prompt on a busy session with -32600 +
// data.code "turn.agent_busy"; the pinned SDK retries only -32003 +
// data.reason "session_busy". Rewrite exactly that shape.
function translateBusy(line) {
  if (line.indexOf("turn.agent_busy") === -1) return line;
  let message;
  try { message = JSON.parse(line); } catch (parseError) { return line; }
  if (message === null || typeof message !== "object") return line;
  const error = message.error;
  if (error === null || typeof error !== "object") return line;
  if (error.code !== -32600) return line;
  const data = error.data;
  if (data === null || typeof data !== "object" || data.code !== "turn.agent_busy") return line;
  error.code = -32003;
  error.data = Object.assign({}, data, { reason: "session_busy" });
  return JSON.stringify(message);
}

// --- Wire pipeline ---------------------------------------------------------
function writeStdout(line) {
  if (!process.stdout.write(line + "\n")) {
    child.stdout.pause();
    process.stdout.once("drain", () => child.stdout.resume());
  }
}

// Fixed internal order per agent line: live-output shape, fs-write handling,
// busy error rewrite. Synthesized fs-write lines carry a status and never
// match the busy shape, so running the whole chain on every emitted line is
// byte-identical to the old nested composition.
function processAgentLine(line) {
  const afterLiveOutput = transforms["live-output"] ? translateLiveOutput(line) : line;
  const afterFsWrite = transforms["fs-write"] ? translateAgentFsWrite(afterLiveOutput) : [afterLiveOutput];
  for (const out of afterFsWrite) {
    writeStdout(transforms.busy ? translateBusy(out) : out);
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

const flushAgent = pumpLines(child.stdout, processAgentLine);

pumpLines(process.stdin, (line) => {
  if (transforms["fs-write"]) {
    handleClientLine(line);
  }
  if (!child.stdin.write(line + "\n")) {
    process.stdin.pause();
    child.stdin.once("drain", () => process.stdin.resume());
  }
});
process.stdin.on("end", () => {
  try { child.stdin.end(); } catch (endError) {}
});
child.stdin.on("error", () => {});

// Drain and forward the agent's stderr: an undrained pipe deadlocks the child
// once it fills the kernel pipe buffer (64 KiB on Linux).
child.stderr.pipe(process.stderr);

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    try { child.kill(signal); } catch (killError) {}
  });
}

child.on("close", (code, signal) => {
  flushAgent();
  const fallback = setTimeout(() => process.exit(code === null ? 1 : code), 1000);
  process.stdout.write("", () => {
    process.stderr.write("", () => {
      clearTimeout(fallback);
      if (signal) {
        process.removeAllListeners(signal);
        try { process.kill(process.pid, signal); return; } catch (killError) {}
        process.exit(1);
      }
      process.exit(code === null ? 0 : code);
    });
  });
});
`;

export function routeKimiLaunchesThroughWireShim<B extends BridgeLike>(
  bridge: B,
  options: WireShimOptions = {},
): B {
  const busy = options.busy !== false;
  const fsWrite = options.fsWrite !== false;
  const liveOutput = options.liveOutput !== false;
  if (!busy && !fsWrite && !liveOutput) {
    return bridge;
  }
  const flags = `busy=${busy ? "1" : "0"},fs-write=${fsWrite ? "1" : "0"},live-output=${liveOutput ? "1" : "0"}`;
  return routeKimiLaunchesThroughProgram(bridge, KIMI_WIRE_SHIM_PROGRAM, {
    launchArgs: [flags],
  });
}