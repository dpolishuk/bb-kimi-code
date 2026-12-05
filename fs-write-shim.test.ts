import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import {
  KIMI_FS_WRITE_SHIM_PROGRAM,
  routeKimiLaunchesThroughFsWriteShim,
} from "./src/fs-write-shim.js";

// The fs-write shim is the plugin-owned ACP wire normalizer for file-write
// attribution: the pinned SDK turns a client's fs/write_text_file into an
// item.close fileChange only when a turn is open, so an autonomous write (no
// prompt in flight, no native edit tool call) used to fall to
// provider/unhandled. The shim wraps exactly that case in a synthesized edit
// tool_call carrying the real path — the SDK opens a bounded agent turn and
// merges the write into a native fileChange — and closes the call with the
// write's real outcome. These tests run the real program in a real child
// process against a scriptable fake agent.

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

type Step = ["emit", string] | ["waitFor", string] | ["exit", number];

interface ShimRun {
  shim: ChildProcessWithoutNullStreams;
  stdoutLines: () => string[];
  stderrText: () => string;
  exit: Promise<{ code: number | null; signal: string | null }>;
}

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

function startShim(steps: Step[]): ShimRun {
  const shim = spawn(
    process.execPath,
    ["-e", KIMI_FS_WRITE_SHIM_PROGRAM, "--", process.execPath, "-e", agentProgram(steps)],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  shim.stdout.setEncoding("utf8");
  shim.stderr.setEncoding("utf8");
  shim.stdout.on("data", (chunk: string) => stdoutChunks.push(chunk));
  shim.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));
  const exit = new Promise<{ code: number | null; signal: string | null }>(
    (resolveExit) => {
      shim.on("exit", (code, signal) => resolveExit({ code, signal }));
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

async function waitForLines(run: ShimRun, count: number): Promise<string[]> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const lines = run.stdoutLines();
    if (lines.length >= count) {
      return lines;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${count} stdout lines, got ${JSON.stringify(lines)}`);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

async function finish(run: ShimRun): Promise<string[]> {
  run.shim.stdin.end();
  await run.exit;
  return run.stdoutLines();
}

describe("kimi fs-write shim program", () => {
  it("wraps a turn-less fs/write in a synthesized edit tool call and closes it on success", async () => {
    const run = startShim([
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]);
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
    const run = startShim([
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]);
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
    const run = startShim([
      ["waitFor", "p1"],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]);
    run.shim.stdin.write(`${promptRequest("p1")}\n`);
    const lines = await waitForLines(run, 1);
    expect(lines).toEqual([fsWriteRequest("w1")]);
    run.shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "w1", result: {} })}\n`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    expect(run.stdoutLines()).toEqual([fsWriteRequest("w1")]);
    await finish(run);
  });

  it("wraps again once the prompt response settled the turn", async () => {
    const run = startShim([
      ["waitFor", "p1"],
      ["emit", promptResponse("p1")],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]);
    run.shim.stdin.write(`${promptRequest("p1")}\n`);
    const lines = await waitForLines(run, 3);
    expect(lines[0]).toBe(promptResponse("p1"));
    const envelope = JSON.parse(lines[1]!) as { method: string };
    expect(envelope.method).toBe("session/update");
    expect(lines[2]).toBe(fsWriteRequest("w1"));
    await finish(run);
  });

  it("passes the write through when a native edit call for the same path is open", async () => {
    const run = startShim([
      ["emit", editToolCall("edit-1", WRITE_PATH)],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]);
    const lines = await waitForLines(run, 2);
    expect(lines).toEqual([editToolCall("edit-1", WRITE_PATH), fsWriteRequest("w1")]);
    await finish(run);
  });

  it("passes the write through when exactly one path-pending edit call is open", async () => {
    const run = startShim([
      ["emit", editToolCall("edit-1")],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]);
    const lines = await waitForLines(run, 2);
    expect(lines).toEqual([editToolCall("edit-1"), fsWriteRequest("w1")]);
    await finish(run);
  });

  it("wraps when the open edit call is for a different path", async () => {
    const run = startShim([
      ["emit", editToolCall("edit-1", "/repo/other.txt")],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]);
    const lines = await waitForLines(run, 3);
    expect(lines[0]).toBe(editToolCall("edit-1", "/repo/other.txt"));
    expect((JSON.parse(lines[1]!) as { method: string }).method).toBe("session/update");
    expect(lines[2]).toBe(fsWriteRequest("w1"));
    await finish(run);
  });

  it("wraps when two open edit calls carry the path (the SDK merge would not fire)", async () => {
    const run = startShim([
      ["emit", editToolCall("edit-1", WRITE_PATH)],
      ["emit", editToolCall("edit-2", WRITE_PATH)],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]);
    const lines = await waitForLines(run, 4);
    expect((JSON.parse(lines[2]!) as { method: string }).method).toBe("session/update");
    expect(lines[3]).toBe(fsWriteRequest("w1"));
    await finish(run);
  });

  it("stops treating a closed edit call as mergeable", async () => {
    const run = startShim([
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
    ]);
    const lines = await waitForLines(run, 4);
    expect((JSON.parse(lines[2]!) as { method: string }).method).toBe("session/update");
    expect(lines[3]).toBe(fsWriteRequest("w1"));
    await finish(run);
  });

  it("resolves relative tool call paths against the session cwd", async () => {
    const run = startShim([
      ["waitFor", "new-1"],
      ["emit", editToolCall("edit-1", "out.txt")],
      ["emit", fsWriteRequest("w1", "/repo/out.txt")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]);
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
    const run = startShim([
      ["waitFor", "load-1"],
      ["emit", editToolCall("edit-1", WRITE_PATH)],
      ["emit", loadResponse],
      ["emit", fsWriteRequest("w1")],
      ["waitFor", "w1"],
      ["exit", 0],
    ]);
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
    const run = startShim([
      ...lookalikes.map((line): Step => ["emit", line]),
      ["exit", 0],
    ]);
    const lines = await finish(run);
    expect(lines).toEqual(lookalikes);
  });

  it("propagates the child exit code", async () => {
    const run = startShim([["exit", 7]]);
    expect((await run.exit).code).toBe(7);
  });

  it("exits nonzero with a stderr note when the wrapped command cannot spawn", async () => {
    const shim = spawn(
      process.execPath,
      ["-e", KIMI_FS_WRITE_SHIM_PROGRAM, "--", "definitely-not-a-real-binary-bb-kimi"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const stderrChunks: string[] = [];
    shim.stderr.setEncoding("utf8");
    shim.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));
    const exit = await new Promise<{ code: number | null }>((resolveExit) => {
      shim.on("exit", (code) => resolveExit({ code }));
    });
    expect(exit.code).not.toBe(0);
    expect(stderrChunks.join("")).not.toBe("");
  });

  it("forwards stdin end to the child so the agent shuts down gracefully", async () => {
    const run = startShim([["waitFor", "never"]]);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    run.shim.stdin.end();
    const exit = await run.exit;
    expect(exit.code).toBe(0);
  });

  it("forwards SIGTERM to the child so the agent is never orphaned", async () => {
    const run = startShim([["waitFor", "never"]]);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    run.shim.kill("SIGTERM");
    const exit = await run.exit;
    expect(exit.signal === "SIGTERM" || exit.code !== null).toBe(true);
  });
});

describe("routeKimiLaunchesThroughFsWriteShim", () => {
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

  it("routes the agent launch through the shim, preserving env and other fields", () => {
    const wrapped = routeKimiLaunchesThroughFsWriteShim(inner);
    wrapped.handleLine(sessionLine("thread/start", launchSpec({ cwd: "/repo" })));

    const spec = forwardedSpec();
    expect(spec.command).toBe(process.execPath);
    expect(spec.args).toEqual(["-e", KIMI_FS_WRITE_SHIM_PROGRAM, "--", "kimi", "acp"]);
    expect(spec.env).toEqual({ KIMI_FLAG: "1" });
    expect(spec.cwd).toBe("/repo");
    expect(spec.displayName).toBe("Kimi Code");
  });

  it("wraps an already busy-shimmed launch spec so both normalizers apply", () => {
    const wrapped = routeKimiLaunchesThroughFsWriteShim(inner);
    wrapped.handleLine(
      sessionLine(
        "thread/start",
        launchSpec({ command: process.execPath, args: ["-e", "busy-program", "--", "kimi", "acp"] }),
      ),
    );

    const spec = forwardedSpec();
    expect(spec.command).toBe(process.execPath);
    expect(spec.args).toEqual([
      "-e",
      KIMI_FS_WRITE_SHIM_PROGRAM,
      "--",
      process.execPath,
      "-e",
      "busy-program",
      "--",
      "kimi",
      "acp",
    ]);
  });

  it.each(["provider/health", "provider/usage", "provider/installation/status", "initialize"])(
    "leaves %s launch specs untouched so maintenance probes the real binary",
    (method) => {
      const wrapped = routeKimiLaunchesThroughFsWriteShim(inner);
      const line = sessionLine(method, launchSpec());
      wrapped.handleLine(line);
      expect(innerLines).toEqual([line]);
    },
  );

  it("never rewrites the same launch spec twice", () => {
    const wrapped = routeKimiLaunchesThroughFsWriteShim(inner);
    wrapped.handleLine(sessionLine("thread/start", launchSpec()));
    const once = innerLines[0]!;
    wrapped.handleLine(once);
    expect(innerLines[1]).toBe(once);
  });

  it("is disabled by the enabled:false option", () => {
    const wrapped = routeKimiLaunchesThroughFsWriteShim(inner, { enabled: false });
    const line = sessionLine("thread/start", launchSpec());
    wrapped.handleLine(line);
    expect(innerLines).toEqual([line]);
  });
});