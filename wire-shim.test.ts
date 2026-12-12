import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { KIMI_WIRE_SHIM_PROGRAM, routeKimiLaunchesThroughWireShim } from "./src/wire-shim.js";

// The wire shim is the plugin-owned ACP wire normalizer: one self-contained
// `node -e` process per session replacing the three nested shims (busy,
// fs-write, live-output). Per agent line it applies, in fixed order: the
// #5525 live-output status fix, the turn-less fs/write_text_file attribution
// envelope, and the turn.agent_busy → session_busy rewrite. These tests run
// the real program in a real child process — with all transforms on, the
// production configuration — so cross-transform interference is covered by
// every domain test. Set BB_KIMI_BUSY_SHIM / BB_KIMI_FS_WRITE_SHIM /
// BB_KIMI_LIVE_OUTPUT_SHIM=0 (host.ts) to skip a transform; the router tests
// pin the flags token plumbing.

const KIMI_BUSY_LINE = JSON.stringify({
  jsonrpc: "2.0",
  id: 7,
  error: {
    code: -32600,
    message: "Invalid request: another turn is already in progress",
    data: { code: "turn.agent_busy" },
  },
});

const LIVE_OUTPUT_LINE = JSON.stringify({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "session-1",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "0:bash-1",
      content: [{ type: "content", content: { type: "text", text: "ready\n" } }],
    },
  },
});

const SESSION_ID = "session-1";
const WRITE_PATH = "/repo/out.txt";

function fsWriteRequest(id: string, path: string = WRITE_PATH): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "fs/write_text_file",
    params: { sessionId: SESSION_ID, path, content: "data\n" },
  });
}

function editToolCall(id: string, path?: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: SESSION_ID,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: id,
        title: "Edit file",
        kind: "edit",
        status: "in_progress",
        ...(path === undefined ? {} : { locations: [{ path }] }),
      },
    },
  });
}

function promptRequest(id: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { sessionId: SESSION_ID, prompt: [{ type: "text", text: "hi" }] },
  });
}

function promptResponse(id: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
}

function sessionNew(cwd: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: "new-1",
    method: "session/new",
    params: { cwd, mcpServers: [] },
  });
}

interface ShimRun {
  shim: ChildProcessWithoutNullStreams;
  stdoutLines: () => string[];
  stderrText: () => string;
  exit: Promise<{ code: number | null; signal: string | null }>;
}

// Every spawned shim is tracked so a test that throws or times out before
// finish() cannot leak the shim and its fake agent: the afterEach below
// terminates and awaits whatever is still running.
const activeShims = new Set<ChildProcessWithoutNullStreams>();

function trackShim(shim: ChildProcessWithoutNullStreams): void {
  activeShims.add(shim);
  shim.once("close", () => {
    activeShims.delete(shim);
  });
}

// SIGTERM first (the shim forwards it to the child); a shim that has not
// closed after a short grace period is SIGKILLed, so cleanup itself can
// never hang. Resolves on "close" (or immediately if the process is already
// gone) so the reaped process leaves no zombie behind.
function reapShim(shim: ChildProcessWithoutNullStreams): Promise<void> {
  return new Promise<void>((resolveReap) => {
    if (shim.exitCode !== null || shim.signalCode !== null) {
      resolveReap();
      return;
    }
    const escalation = setTimeout(() => {
      if (shim.exitCode === null && shim.signalCode === null) {
        shim.kill("SIGKILL");
      }
    }, 1_000);
    shim.once("close", () => {
      clearTimeout(escalation);
      resolveReap();
    });
    shim.kill("SIGTERM");
    // The process may have exited between the check above and the listener
    // registration, in which case "close" already fired and never will again.
    if (shim.exitCode !== null || shim.signalCode !== null) {
      clearTimeout(escalation);
      resolveReap();
    }
  });
}

afterEach(async () => {
  const leaked = [...activeShims];
  activeShims.clear();
  await Promise.all(leaked.map(reapShim));
});

function startShim(childProgram: string, flags?: string): ShimRun {
  const shim = spawn(
    process.execPath,
    [
      "-e",
      KIMI_WIRE_SHIM_PROGRAM,
      "--",
      ...(flags === undefined ? [] : [flags]),
      process.execPath,
      "-e",
      childProgram,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  trackShim(shim);
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  shim.stdout.setEncoding("utf8");
  shim.stderr.setEncoding("utf8");
  shim.stdout.on("data", (chunk: string) => stdoutChunks.push(chunk));
  shim.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));
  const exit = new Promise<{ code: number | null; signal: string | null }>(
    (resolveExit) => {
      // "close" fires after "exit" AND after the stdio streams closed, so
      // stdout/stderr captured when it resolves is complete under load.
      shim.on("close", (code, signal) => resolveExit({ code, signal }));
    },
  );
  return {
    shim,
    stdoutLines: () =>
      stdoutChunks.join("").split("\n").filter((line) => line !== ""),
    stderrText: () => stderrChunks.join(""),
    exit,
  };
}

async function waitForStdout(run: ShimRun, predicate: (stdout: string) => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const stdout = run.stdoutLines().join("\n");
    if (predicate(stdout)) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}; stdout so far: ${JSON.stringify(stdout)}`);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

async function waitForStderr(run: ShimRun, predicate: (stderr: string) => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const stderr = run.stderrText();
    if (predicate(stderr)) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}; stderr length so far: ${stderr.length}`);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

async function waitForLines(run: ShimRun, count: number): Promise<string[]> {
  await waitForStdout(run, (stdout) => stdout.split("\n").filter((line) => line !== "").length >= count, `${count} stdout lines`);
  return run.stdoutLines();
}

// A child that prints each configured stdout chunk verbatim (base64-decoded
// so byte splits are exact), then waits for stdin to end. Chunks let tests
// split lines and multibyte characters across writes. After the last chunk's
// write completes the child reports readiness on stderr, so the test ends
// stdin only once every chunk is provably written — no fixed startup delay.
function echoChildProgram(chunksBase64: string[]): string {
  return `
const chunks = ${JSON.stringify(chunksBase64)};
let index = 0;
function writeNext() {
  if (index >= chunks.length) {
    process.stderr.write("CHUNKS_WRITTEN\\n");
    return;
  }
  process.stdout.write(Buffer.from(chunks[index], "base64"), () => setTimeout(writeNext, 25));
  index += 1;
}
writeNext();
process.stdin.on("data", () => {});
process.stdin.on("end", () => process.exit(0));
`;
}

async function runShimOverChunks(chunks: Buffer[]): Promise<ShimRun> {
  const run = startShim(echoChildProgram(chunks.map((chunk) => chunk.toString("base64"))));
  await waitForStderr(run, (stderr) => stderr.includes("CHUNKS_WRITTEN"), "the chunk readiness marker");
  run.shim.stdin.end();
  await run.exit;
  return run;
}

type Step = ["emit", string] | ["waitFor", string] | ["exit", number];

// A fake agent executing a step script: emit writes a stdout line, waitFor
// pauses until a client line with the given id arrives, exit terminates.
function agentProgram(steps: Step[]): string {
  return `
const steps = ${JSON.stringify(steps)};
let index = 0;
let waitingFor;
let buffer = "";
function run() {
  while (index < steps.length) {
    const step = steps[index];
    index += 1;
    if (step[0] === "emit") {
      process.stdout.write(step[1] + "\\n");
      continue;
    }
    if (step[0] === "waitFor") {
      waitingFor = String(step[1]);
      return;
    }
    if (step[0] === "exit") {
      process.exit(step[1]);
    }
  }
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let i = buffer.indexOf("\\n");
  while (i !== -1) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    if (waitingFor !== undefined) {
      let msg;
      try { msg = JSON.parse(line); } catch { msg = undefined; }
      if (msg && String(msg.id) === waitingFor) {
        waitingFor = undefined;
        run();
      }
    }
    i = buffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
run();
`;
}

async function finish(run: ShimRun): Promise<string[]> {
  run.shim.stdin.end();
  await run.exit;
  return run.stdoutLines();
}

describe("kimi wire shim program source", () => {
  it("stays String.raw-safe: no backticks or ${ sequences", () => {
    expect(KIMI_WIRE_SHIM_PROGRAM).not.toContain("`");
    expect(KIMI_WIRE_SHIM_PROGRAM).not.toContain("${");
  });
});

describe("kimi wire shim program: busy domain", () => {
  it("translates the exact Kimi busy rejection to the SDK session_busy shape", async () => {
    const run = await runShimOverChunks([Buffer.from(`${KIMI_BUSY_LINE}\n`, "utf8")]);
    const lines = run.stdoutLines();
    expect(lines).toHaveLength(1);
    const translated = JSON.parse(lines[0]!) as {
      id: number;
      error: { code: number; message: string; data: Record<string, unknown> };
    };
    expect(translated.id).toBe(7);
    expect(translated.error.code).toBe(-32003);
    expect(translated.error.message).toBe(
      "Invalid request: another turn is already in progress",
    );
    expect(translated.error.data).toEqual({
      code: "turn.agent_busy",
      reason: "session_busy",
    });
  });

  it("forwards non-busy lines byte-identically, including lookalikes", async () => {
    const lookalikes = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32600, message: "Invalid request", data: { code: "turn.other" } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        error: { code: -32000, message: "turn.agent_busy in a message", data: { code: "turn.agent_busy" } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { text: "turn.agent_busy" } },
      }),
      "not json at all: turn.agent_busy",
    ];
    const run = await runShimOverChunks([Buffer.from(`${lookalikes.join("\n")}\n`, "utf8")]);
    expect(run.stdoutLines()).toEqual(lookalikes);
  });
});

describe("kimi wire shim program: live-output domain", () => {
  it("adds in_progress to the exact #5525 status-less live-output update", async () => {
    const run = await runShimOverChunks([Buffer.from(`${LIVE_OUTPUT_LINE}\n`, "utf8")]);
    const lines = run.stdoutLines();
    expect(lines).toHaveLength(1);
    const translated = JSON.parse(lines[0]!) as {
      method: string;
      params: { sessionId: string; update: Record<string, unknown> };
    };
    expect(translated.method).toBe("session/update");
    expect(translated.params.sessionId).toBe("session-1");
    expect(translated.params.update).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "0:bash-1",
      status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: "ready\n" } }],
    });
  });

  it("forwards non-target lines byte-identically, including lookalikes", async () => {
    const lookalikes = [
      // A tool_call_update that already carries a status.
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "session-1",
          update: { sessionUpdate: "tool_call_update", toolCallId: "0:bash-1", status: "completed" },
        },
      }),
      // A status-less update without content (e.g. a locations refresh).
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "session-1",
          update: { sessionUpdate: "tool_call_update", toolCallId: "0:bash-1" },
        },
      }),
      // A status-less update whose content has no text part (a diff).
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "0:edit-1",
            content: [{ type: "diff", path: "/tmp/a", oldText: "a", newText: "b" }],
          },
        },
      }),
      // A tool_call (open) — never touched, even without status.
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "0:bash-1",
            title: "Bash",
            content: [{ type: "content", content: { type: "text", text: "ready\n" } }],
          },
        },
      }),
      // A response carrying the string in its payload.
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn", note: "tool_call_update" } }),
      // A non-session/update notification.
      JSON.stringify({ jsonrpc: "2.0", method: "session/other", params: { update: { sessionUpdate: "tool_call_update" } } }),
      "not json at all: tool_call_update",
    ];
    const run = await runShimOverChunks([Buffer.from(`${lookalikes.join("\n")}\n`, "utf8")]);
    expect(run.stdoutLines()).toEqual(lookalikes);
  });
});

describe("kimi wire shim program: fs-write domain", () => {
  it("wraps a turn-less fs/write in a synthesized edit tool call and closes it on success", async () => {
    const run = startShim(agentProgram([
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]));
    const beforeResponse = await waitForLines(run, 2);
    const envelope = JSON.parse(beforeResponse[0]!) as {
      method: string;
      params: { sessionId: string; update: Record<string, unknown> };
    };
    expect(envelope.method).toBe("session/update");
    expect(envelope.params.sessionId).toBe(SESSION_ID);
    expect(envelope.params.update).toMatchObject({
      sessionUpdate: "tool_call",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: WRITE_PATH }],
    });
    const toolCallId = envelope.params.update.toolCallId as string;
    expect(toolCallId).toMatch(/^bb-fswrite-/);
    // The original request passes through unchanged after the envelope.
    expect(beforeResponse[1]).toBe(fsWriteRequest("w1"));

    run.shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "w1", result: {} })}\n`);
    const lines = await waitForLines(run, 3);
    const close = JSON.parse(lines[2]!) as { params: { update: Record<string, unknown> } };
    expect(close.params.update).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
    });
    await finish(run);
  });

  it("closes the synthesized call as failed when the client answers the write with an error", async () => {
    const run = startShim(agentProgram([
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]));
    const lines = await waitForLines(run, 2);
    const envelope = JSON.parse(lines[0]!) as { params: { update: { toolCallId: string } } };
    run.shim.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: "w1", error: { code: -32000, message: "denied" } })}\n`,
    );
    const after = await waitForLines(run, 3);
    const close = JSON.parse(after[2]!) as { params: { update: Record<string, unknown> } };
    expect(close.params.update).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: envelope.params.update.toolCallId,
      status: "failed",
    });
    await finish(run);
  });

  it("passes the write through untouched while a prompt is in flight", async () => {
    const run = startShim(agentProgram([
      ["waitFor", "p1"],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]));
    run.shim.stdin.write(`${promptRequest("p1")}\n`);
    const lines = await waitForLines(run, 1);
    expect(lines).toEqual([fsWriteRequest("w1")]);
    run.shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "w1", result: {} })}\n`);
    // Deterministic negative assertion: after the child exits, the wire must
    // contain the write request and nothing else — no synthesized envelope
    // and no close line may appear even after the client answered the write.
    const all = await finish(run);
    expect(all).toEqual([fsWriteRequest("w1")]);
  });

  it("wraps again once the prompt response settled the turn", async () => {
    const run = startShim(agentProgram([
      ["waitFor", "p1"],
      ["emit", promptResponse("p1")],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]));
    run.shim.stdin.write(`${promptRequest("p1")}\n`);
    const lines = await waitForLines(run, 3);
    expect(lines[0]).toBe(promptResponse("p1"));
    const envelope = JSON.parse(lines[1]!) as { method: string };
    expect(envelope.method).toBe("session/update");
    expect(lines[2]).toBe(fsWriteRequest("w1"));
    await finish(run);
  });

  it("passes the write through when a native edit call for the same path is open", async () => {
    const run = startShim(agentProgram([
      ["emit", editToolCall("edit-1", WRITE_PATH)],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]));
    const lines = await waitForLines(run, 2);
    expect(lines).toEqual([editToolCall("edit-1", WRITE_PATH), fsWriteRequest("w1")]);
    await finish(run);
  });

  it("passes the write through when exactly one path-pending edit call is open", async () => {
    const run = startShim(agentProgram([
      ["emit", editToolCall("edit-1")],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]));
    const lines = await waitForLines(run, 2);
    expect(lines).toEqual([editToolCall("edit-1"), fsWriteRequest("w1")]);
    await finish(run);
  });

  it("wraps when the open edit call is for a different path", async () => {
    const run = startShim(agentProgram([
      ["emit", editToolCall("edit-1", "/repo/other.txt")],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]));
    const lines = await waitForLines(run, 3);
    expect(lines[0]).toBe(editToolCall("edit-1", "/repo/other.txt"));
    expect((JSON.parse(lines[1]!) as { method: string }).method).toBe("session/update");
    expect(lines[2]).toBe(fsWriteRequest("w1"));
    await finish(run);
  });

  it("wraps when two open edit calls carry the path (the SDK merge would not fire)", async () => {
    const run = startShim(agentProgram([
      ["emit", editToolCall("edit-1", WRITE_PATH)],
      ["emit", editToolCall("edit-2", WRITE_PATH)],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]));
    const lines = await waitForLines(run, 4);
    expect((JSON.parse(lines[2]!) as { method: string }).method).toBe("session/update");
    expect(lines[3]).toBe(fsWriteRequest("w1"));
    await finish(run);
  });

  it("stops treating a closed edit call as mergeable", async () => {
    const run = startShim(agentProgram([
      ["emit", editToolCall("edit-1", WRITE_PATH)],
      [
        "emit",
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: SESSION_ID,
            update: { sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "completed" },
          },
        }),
      ],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]));
    const lines = await waitForLines(run, 4);
    expect((JSON.parse(lines[2]!) as { method: string }).method).toBe("session/update");
    expect(lines[3]).toBe(fsWriteRequest("w1"));
    await finish(run);
  });

  it("resolves relative tool call paths against the session cwd", async () => {
    const run = startShim(agentProgram([
      ["waitFor", "new-1"],
      ["emit", editToolCall("edit-1", "out.txt")],
      ["emit", fsWriteRequest("w1", "/repo/out.txt")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]));
    run.shim.stdin.write(`${sessionNew("/repo")}\n`);
    const lines = await waitForLines(run, 2);
    // The relative "out.txt" resolves to /repo/out.txt, so the write merges
    // into the native call instead of getting an envelope.
    expect(lines).toEqual([editToolCall("edit-1", "out.txt"), fsWriteRequest("w1", "/repo/out.txt")]);
    await finish(run);
  });

  it("does not track edit calls replayed during session/load", async () => {
    const loadRequest = JSON.stringify({
      jsonrpc: "2.0",
      id: "load-1",
      method: "session/load",
      params: { sessionId: SESSION_ID, cwd: "/repo", mcpServers: [] },
    });
    const loadResponse = JSON.stringify({ jsonrpc: "2.0", id: "load-1", result: {} });
    const run = startShim(agentProgram([
      ["waitFor", "load-1"],
      ["emit", editToolCall("edit-1", WRITE_PATH)],
      ["emit", loadResponse],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]));
    run.shim.stdin.write(`${loadRequest}\n`);
    const lines = await waitForLines(run, 4);
    // The replayed edit call must not suppress the envelope: the SDK does not
    // track replayed calls either, so the write would arrive turn-less.
    expect((JSON.parse(lines[2]!) as { method: string }).method).toBe("session/update");
    expect(lines[3]).toBe(fsWriteRequest("w1"));
    await finish(run);
  });

  it("forwards unrelated agent lines byte-identically", async () => {
    const lookalikes = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: SESSION_ID, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fs/write_text_file" } } },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: "r1",
        method: "fs/read_text_file",
        params: { sessionId: SESSION_ID, path: WRITE_PATH },
      }),
      "not json at all",
    ];
    const run = startShim(agentProgram([
      ...lookalikes.map((line): Step => ["emit", line]),
      ["exit", 0],
    ]));
    const lines = await finish(run);
    expect(lines).toEqual(lookalikes);
  });
});

describe("kimi wire shim program: process lifecycle", () => {
  it("reassembles lines and multibyte characters split across chunks", async () => {
    const busy = JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      error: {
        code: -32600,
        message: "Занято: another turn is already in progress",
        data: { code: "turn.agent_busy" },
      },
    });
    const bytes = Buffer.from(`${busy}\n`, "utf8");
    // Split inside the two-byte UTF-8 encoding of "З" so a naive
    // chunk.toString() proxy would corrupt the line.
    const splitAt = bytes.indexOf(Buffer.from("З", "utf8")) + 1;
    const run = await runShimOverChunks([bytes.subarray(0, splitAt), bytes.subarray(splitAt)]);
    const lines = run.stdoutLines();
    expect(lines).toHaveLength(1);
    const translated = JSON.parse(lines[0]!) as { error: { code: number; message: string } };
    expect(translated.error.code).toBe(-32003);
    expect(translated.error.message).toBe("Занято: another turn is already in progress");
  });

  it("flushes a trailing partial line through the transform chain when the child exits", async () => {
    // The child writes its partial (newline-less) line only after a stdin
    // nudge, then reports the write on stderr — so the test ends stdin only
    // after the shim provably holds the partial line. No fixed sleeps.
    const run = startShim(`
process.stdin.setEncoding("utf8");
process.stdin.on("data", () => {
  process.stdout.write(${JSON.stringify(LIVE_OUTPUT_LINE)});
  process.stderr.write("PARTIAL_WRITTEN\\n");
});
process.stdin.on("end", () => process.exit(0));
`);
    run.shim.stdin.write("go\n");
    await waitForStderr(run, (stderr) => stderr.includes("PARTIAL_WRITTEN"), "the partial-line write marker");
    run.shim.stdin.end();
    await run.exit;
    const lines = run.stdoutLines();
    expect(lines).toHaveLength(1);
    const translated = JSON.parse(lines[0]!) as { params: { update: { status: string } } };
    expect(translated.params.update.status).toBe("in_progress");
  });

  it("passes shim stdin to the child and child stderr to shim stderr", async () => {
    const run = startShim(`
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  process.stderr.write("child saw: " + chunk);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { echoed: chunk.trim() } }) + "\\n");
});
`);
    run.shim.stdin.write("hello agent\n");
    await waitForStdout(run, (stdout) => stdout.includes("hello agent"), "the echoed line");
    run.shim.stdin.end();
    await run.exit;
    expect(run.stdoutLines()).toEqual([
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { echoed: "hello agent" } }),
    ]);
    expect(run.stderrText()).toContain("child saw: hello agent");
  });

  it("drains more than a pipe buffer of child stderr without deadlocking and preserves it", async () => {
    // Regression: the old fs-write shim never drained child.stderr, so a
    // child writing more than the 64 KiB kernel pipe buffer blocked before
    // its stdout marker — a deadlock, not just lost logs.
    const run = startShim(`
const chunk = Buffer.alloc(64 * 1024, "x");
let written = 0;
function pump() {
  while (written < 4) {
    written += 1;
    if (!process.stderr.write(chunk)) {
      process.stderr.once("drain", pump);
      return;
    }
  }
  process.stdout.write("STDERR_DONE_MARKER\\n");
}
pump();
process.stdin.on("data", () => {});
process.stdin.on("end", () => process.exit(0));
`);
    // The marker proves the child finished all its stderr writes (no deadlock
    // on the full pipe); the shim's forwarding may still be in flight, so the
    // length is awaited, not assumed.
    await waitForStdout(run, (stdout) => stdout.includes("STDERR_DONE_MARKER"), "the post-stderr stdout marker");
    await waitForStderr(run, (stderr) => stderr.length === 256 * 1024, "the full 256 KiB of forwarded stderr");
    run.shim.stdin.end();
    const exit = await run.exit;
    expect(exit.code).toBe(0);
    // stderr flushed before exit: the full content survived process teardown.
    expect(run.stderrText()).toHaveLength(256 * 1024);
  });

  it("propagates the child exit code", async () => {
    const run = startShim("process.stdin.on(\"data\", () => {}); process.exit(7);");
    await run.exit;
    expect((await run.exit).code).toBe(7);
  });

  it("exits 2 with a stderr note when no agent command is given", async () => {
    const shim = spawn(process.execPath, ["-e", KIMI_WIRE_SHIM_PROGRAM, "--"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    trackShim(shim);
    const stderrChunks: string[] = [];
    shim.stderr.setEncoding("utf8");
    shim.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));
    const exit = await new Promise<{ code: number | null }>((resolveExit) => {
      shim.on("close", (code) => resolveExit({ code }));
    });
    expect(exit.code).toBe(2);
    expect(stderrChunks.join("")).toContain("no agent command given");
  });

  it("exits nonzero with a stderr note when the wrapped command cannot spawn", async () => {
    const shim = spawn(
      process.execPath,
      ["-e", KIMI_WIRE_SHIM_PROGRAM, "--", "definitely-not-a-real-binary-bb-kimi"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    trackShim(shim);
    const stderrChunks: string[] = [];
    shim.stderr.setEncoding("utf8");
    shim.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));
    const exit = await new Promise<{ code: number | null }>((resolveExit) => {
      shim.on("close", (code) => resolveExit({ code }));
    });
    expect(exit.code).not.toBe(0);
    expect(stderrChunks.join("")).not.toBe("");
  });

  it("forwards stdin end to the child so the agent shuts down gracefully", async () => {
    const run = startShim(agentProgram([["waitFor", "never"]]));
    run.shim.stdin.end();
    const exit = await run.exit;
    expect(exit.code).toBe(0);
  });

  // Readiness is explicit: the child installs its SIGTERM handler, then prints
  // a marker line; the test kills only after the marker arrives. Exit 42 is
  // the child's own handler exit code, so a pass proves the signal reached the
  // child — no fixed sleeps, no tautological disjunctions. Runs in every
  // kill-switch configuration so each domain's path is proven.
  it.each([
    ["busy=1,fs-write=0,live-output=0"],
    ["busy=0,fs-write=1,live-output=0"],
    ["busy=0,fs-write=0,live-output=1"],
    ["busy=1,fs-write=1,live-output=1"],
  ])("forwards SIGTERM to the child (exit 42) with flags %s", async (flags) => {
    const run = startShim(
      `
process.stdin.on("data", () => {});
process.on("SIGTERM", () => process.exit(42));
process.stdout.write("READY_FOR_SIGTERM\\n");
`,
      flags,
    );
    await waitForStdout(run, (stdout) => stdout.includes("READY_FOR_SIGTERM"), "the child readiness marker");
    run.shim.kill("SIGTERM");
    const exit = await run.exit;
    expect(exit.code).toBe(42);
  });
});

describe("routeKimiLaunchesThroughWireShim", () => {
  const innerLines: string[] = [];
  const inner = {
    handleLine(line: string) {
      innerLines.push(line);
    },
  };

  afterEach(() => {
    innerLines.length = 0;
  });

  function launchSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      displayName: "Kimi Code",
      command: "kimi",
      args: ["acp"],
      env: { KIMI_FLAG: "1" },
      ...overrides,
    };
  }

  function sessionLine(method: string, spec: Record<string, unknown> | null): string {
    return JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method,
      params: {
        threadId: "thr_1",
        options: {
          permissionMode: "full",
          providerOptions: spec === null ? {} : { acpDialect: "kimi", acpLaunchSpec: spec },
        },
      },
    });
  }

  function forwardedSpec(): Record<string, unknown> {
    expect(innerLines).toHaveLength(1);
    const message = JSON.parse(innerLines[0]!) as {
      params: { options: { providerOptions: { acpLaunchSpec: Record<string, unknown> } } };
    };
    return message.params.options.providerOptions.acpLaunchSpec;
  }

  it.each(["thread/start", "thread/resume", "thread/fork", "turn/start", "turn/steer"])(
    "routes the agent launch of %s through exactly one shim process, preserving env and other fields",
    (method) => {
      const wrapped = routeKimiLaunchesThroughWireShim(inner);
      wrapped.handleLine(sessionLine(method, launchSpec({ cwd: "/repo" })));

      const spec = forwardedSpec();
      // One `node -e` program per session: the three nested shim processes are
      // gone, the flags token carries the kill switches.
      expect(spec.command).toBe(process.execPath);
      expect(spec.args).toEqual([
        "-e",
        KIMI_WIRE_SHIM_PROGRAM,
        "--",
        "busy=1,fs-write=1,live-output=1",
        "kimi",
        "acp",
      ]);
      expect((spec.args as string[]).filter((arg) => arg === "-e")).toHaveLength(1);
      expect(spec.env).toEqual({ KIMI_FLAG: "1" });
      expect(spec.cwd).toBe("/repo");
      expect(spec.displayName).toBe("Kimi Code");
    },
  );

  describe("under the bb desktop (Electron) runtime", () => {
    // In the desktop app process.execPath is the Electron launcher, which
    // ignores \`-e\` and starts the app unless ELECTRON_RUN_AS_NODE=1 is set
    // in the child's environment (issue #18).
    const versions = process.versions as Record<string, string | undefined>;
    let hadElectron = false;
    let originalElectron: string | undefined;

    beforeEach(() => {
      hadElectron = Object.prototype.hasOwnProperty.call(versions, "electron");
      originalElectron = versions.electron;
    });

    afterEach(() => {
      if (hadElectron) {
        Object.defineProperty(versions, "electron", { value: originalElectron, configurable: true });
      } else {
        delete versions.electron;
      }
    });

    function setElectron(value: string | undefined): void {
      if (value === undefined) {
        delete versions.electron;
        return;
      }
      Object.defineProperty(versions, "electron", { value, configurable: true, enumerable: true });
    }

    it("adds ELECTRON_RUN_AS_NODE=1 to the spec env and keeps the other env entries", () => {
      setElectron("44.10.2");
      const wrapped = routeKimiLaunchesThroughWireShim(inner);
      wrapped.handleLine(sessionLine("thread/start", launchSpec({ env: { KIMI_FLAG: "1" } })));

      expect(forwardedSpec().env).toEqual({ KIMI_FLAG: "1", ELECTRON_RUN_AS_NODE: "1" });
    });

    it("creates the spec env when the launch spec carries none, without copying process.env", () => {
      setElectron("44.10.2");
      const wrapped = routeKimiLaunchesThroughWireShim(inner);
      const { env: _env, ...specWithoutEnv } = launchSpec();
      wrapped.handleLine(sessionLine("thread/start", specWithoutEnv));

      expect(forwardedSpec().env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
    });

    it("does not add ELECTRON_RUN_AS_NODE under plain Node", () => {
      setElectron(undefined);
      const wrapped = routeKimiLaunchesThroughWireShim(inner);
      wrapped.handleLine(sessionLine("thread/start", launchSpec({ env: { KIMI_FLAG: "1" } })));
      expect(forwardedSpec().env).toEqual({ KIMI_FLAG: "1" });

      innerLines.length = 0;
      const { env: _env, ...specWithoutEnv } = launchSpec();
      wrapped.handleLine(sessionLine("thread/start", specWithoutEnv));
      expect(forwardedSpec()).not.toHaveProperty("env");
    });

    it("leaves launch specs that are not rewritten untouched", () => {
      setElectron("44.10.2");
      const wrapped = routeKimiLaunchesThroughWireShim(inner);
      const line = sessionLine(
        "thread/start",
        launchSpec({ modelCli: { listArgs: ["models"], primaryModels: [] } }),
      );
      wrapped.handleLine(line);
      expect(innerLines).toEqual([line]);
    });
  });

  it.each([
    [{ busy: false }, "busy=0,fs-write=1,live-output=1"],
    [{ fsWrite: false }, "busy=1,fs-write=0,live-output=1"],
    [{ liveOutput: false }, "busy=1,fs-write=1,live-output=0"],
  ] as const)("maps each kill-switch option to its flags token", (options, expectedFlags) => {
    const wrapped = routeKimiLaunchesThroughWireShim(inner, options);
    wrapped.handleLine(sessionLine("thread/start", launchSpec()));

    const spec = forwardedSpec();
    expect(spec.args).toEqual(["-e", KIMI_WIRE_SHIM_PROGRAM, "--", expectedFlags, "kimi", "acp"]);
  });

  it("returns the bridge unchanged when every transform is disabled", () => {
    const wrapped = routeKimiLaunchesThroughWireShim(inner, {
      busy: false,
      fsWrite: false,
      liveOutput: false,
    });
    expect(wrapped).toBe(inner);
    const line = sessionLine("thread/start", launchSpec());
    wrapped.handleLine(line);
    expect(innerLines).toEqual([line]);
  });

  it.each(["provider/health", "provider/usage", "provider/installation/status", "initialize"])(
    "leaves %s launch specs untouched so maintenance probes the real binary",
    (method) => {
      const wrapped = routeKimiLaunchesThroughWireShim(inner);
      const line = sessionLine(method, launchSpec());
      wrapped.handleLine(line);
      expect(innerLines).toEqual([line]);
    },
  );

  it("forwards lines without launch specs by reference", () => {
    const wrapped = routeKimiLaunchesThroughWireShim(inner);
    const line = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/stop", params: {} });
    wrapped.handleLine(line);
    expect(innerLines[0]).toBe(line);
  });

  it("never rewrites the same launch spec twice", () => {
    const wrapped = routeKimiLaunchesThroughWireShim(inner);
    wrapped.handleLine(sessionLine("thread/start", launchSpec()));
    const once = innerLines[0]!;
    wrapped.handleLine(once);
    expect(innerLines[1]).toBe(once);
  });

  it("skips launch specs that select models or permissions through the CLI", () => {
    const wrapped = routeKimiLaunchesThroughWireShim(inner);
    const line = sessionLine(
      "thread/start",
      launchSpec({ modelCli: { listArgs: ["models"], primaryModels: [] } }),
    );
    wrapped.handleLine(line);
    expect(innerLines).toEqual([line]);
  });

  it("passes malformed lines through untouched", () => {
    const wrapped = routeKimiLaunchesThroughWireShim(inner);
    wrapped.handleLine("not json with acpLaunchSpec inside");
    expect(innerLines).toEqual(["not json with acpLaunchSpec inside"]);
  });
});
