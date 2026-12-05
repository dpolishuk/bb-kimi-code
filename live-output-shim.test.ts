import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import {
  KIMI_LIVE_OUTPUT_SHIM_PROGRAM,
  routeKimiLaunchesThroughLiveOutputShim,
} from "./src/live-output-shim.js";

// The shim is the plugin-owned ACP wire normalizer for Kimi 2.9.0's #5525
// live command output: the SDK only surfaces a running command's cumulative
// output when the tool_call_update carries status "in_progress", while Kimi
// sends the snapshots with no status. The shim runs the real agent behind
// `node -e` and adds the status to exactly that shape; every other byte
// passes through. These tests run the real program in a real child process.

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

interface ShimRun {
  shim: ChildProcessWithoutNullStreams;
  stdoutLines: () => string[];
  stderrText: () => string;
  exit: Promise<{ code: number | null; signal: string | null }>;
}

function startShim(childProgram: string): ShimRun {
  const shim = spawn(
    process.execPath,
    ["-e", KIMI_LIVE_OUTPUT_SHIM_PROGRAM, "--", process.execPath, "-e", childProgram],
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

// A child that prints each configured stdout chunk verbatim (base64-decoded
// so byte splits are exact), then waits for stdin to end. Chunks let tests
// split lines and multibyte characters across writes.
function echoChildProgram(chunksBase64: string[]): string {
  return `
const chunks = ${JSON.stringify(chunksBase64)};
let index = 0;
function writeNext() {
  if (index >= chunks.length) return;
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
  await new Promise((resolveWait) => setTimeout(resolveWait, 50 + chunks.length * 60));
  run.shim.stdin.end();
  await run.exit;
  return run;
}

describe("kimi live-output shim program", () => {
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

  it("reassembles lines and multibyte characters split across chunks", async () => {
    const update = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "0:bash-1",
          content: [{ type: "content", content: { type: "text", text: "готово\n" } }],
        },
      },
    });
    const bytes = Buffer.from(`${update}\n`, "utf8");
    // Split inside the two-byte UTF-8 encoding of "г" so a naive
    // chunk.toString() proxy would corrupt the line.
    const splitAt = bytes.indexOf(Buffer.from("г", "utf8")) + 1;
    const run = await runShimOverChunks([bytes.subarray(0, splitAt), bytes.subarray(splitAt)]);
    const lines = run.stdoutLines();
    expect(lines).toHaveLength(1);
    const translated = JSON.parse(lines[0]!) as {
      params: { update: { status: string; content: Array<{ content: { text: string } }> } };
    };
    expect(translated.params.update.status).toBe("in_progress");
    expect(translated.params.update.content[0]?.content.text).toBe("готово\n");
  });

  it("flushes a trailing partial line when the child exits", async () => {
    const run = startShim(`
process.stdout.write(${JSON.stringify(LIVE_OUTPUT_LINE)});
process.stdin.on("data", () => {});
process.stdin.on("end", () => process.exit(0));
`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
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
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    run.shim.stdin.end();
    await run.exit;
    expect(run.stdoutLines()).toEqual([
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { echoed: "hello agent" } }),
    ]);
    expect(run.stderrText()).toContain("child saw: hello agent");
  });

  it("propagates the child exit code", async () => {
    const run = startShim("process.stdin.on(\"data\", () => {}); process.exit(7);");
    await run.exit;
    expect((await run.exit).code).toBe(7);
  });

  it("exits nonzero with a stderr note when the wrapped command cannot spawn", async () => {
    const shim = spawn(
      process.execPath,
      ["-e", KIMI_LIVE_OUTPUT_SHIM_PROGRAM, "--", "definitely-not-a-real-binary-bb-kimi"],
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

  it("forwards SIGTERM to the child so the agent is never orphaned", async () => {
    const run = startShim(`
process.stdin.on("data", () => {});
process.on("SIGTERM", () => process.exit(42));
`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    run.shim.kill("SIGTERM");
    const exit = await run.exit;
    expect(exit.code).toBe(42);
  });
});

describe("routeKimiLaunchesThroughLiveOutputShim", () => {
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
    "routes the agent launch of %s through the shim, preserving env and other fields",
    (method) => {
      const wrapped = routeKimiLaunchesThroughLiveOutputShim(inner);
      wrapped.handleLine(sessionLine(method, launchSpec({ cwd: "/repo" })));

      const spec = forwardedSpec();
      expect(spec.command).toBe(process.execPath);
      expect(spec.args).toEqual(["-e", KIMI_LIVE_OUTPUT_SHIM_PROGRAM, "--", "kimi", "acp"]);
      expect(spec.env).toEqual({ KIMI_FLAG: "1" });
      expect(spec.cwd).toBe("/repo");
      expect(spec.displayName).toBe("Kimi Code");
    },
  );

  it.each(["provider/health", "provider/usage", "provider/installation/status", "initialize"])(
    "leaves %s launch specs untouched so maintenance probes the real binary",
    (method) => {
      const wrapped = routeKimiLaunchesThroughLiveOutputShim(inner);
      const line = sessionLine(method, launchSpec());
      wrapped.handleLine(line);
      expect(innerLines).toEqual([line]);
    },
  );

  it("forwards lines without launch specs by reference", () => {
    const wrapped = routeKimiLaunchesThroughLiveOutputShim(inner);
    const line = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/stop", params: {} });
    wrapped.handleLine(line);
    expect(innerLines[0]).toBe(line);
  });

  it("never rewrites the same launch spec twice", () => {
    const wrapped = routeKimiLaunchesThroughLiveOutputShim(inner);
    wrapped.handleLine(sessionLine("thread/start", launchSpec()));
    const once = innerLines[0]!;
    wrapped.handleLine(once);
    expect(innerLines[1]).toBe(once);
  });

  it("skips launch specs that select models or permissions through the CLI", () => {
    const wrapped = routeKimiLaunchesThroughLiveOutputShim(inner);
    const line = sessionLine(
      "thread/start",
      launchSpec({ modelCli: { listArgs: ["models"], primaryModels: [] } }),
    );
    wrapped.handleLine(line);
    expect(innerLines).toEqual([line]);
  });

  it("passes malformed lines through untouched", () => {
    const wrapped = routeKimiLaunchesThroughLiveOutputShim(inner);
    wrapped.handleLine("not json with acpLaunchSpec inside");
    expect(innerLines).toEqual(["not json with acpLaunchSpec inside"]);
  });

  it("is disabled by the enabled:false option", () => {
    const wrapped = routeKimiLaunchesThroughLiveOutputShim(inner, { enabled: false });
    const line = sessionLine("thread/start", launchSpec());
    wrapped.handleLine(line);
    expect(innerLines).toEqual([line]);
  });
});
