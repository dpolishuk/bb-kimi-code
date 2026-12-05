import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import {
  KIMI_BUSY_SHIM_PROGRAM,
  routeKimiLaunchesThroughBusyShim,
} from "./src/busy-shim.js";

// The shim is the plugin-owned ACP wire normalizer: SDK 0.6.138 retries a
// prompt only for -32003 + data.reason "session_busy", while kimi rejects a
// prompt on a busy session with -32600 + data.code "turn.agent_busy". The
// shim runs the real agent behind `node -e` and rewrites exactly that error
// shape so the SDK's bounded busy wait/retry applies; every other byte passes
// through. These tests run the real program in a real child process.

const KIMI_BUSY_LINE = JSON.stringify({
  jsonrpc: "2.0",
  id: 7,
  error: {
    code: -32600,
    message: "Invalid request: another turn is already in progress",
    data: { code: "turn.agent_busy" },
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
    ["-e", KIMI_BUSY_SHIM_PROGRAM, "--", process.execPath, "-e", childProgram],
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

describe("kimi busy shim program", () => {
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

  it("flushes a trailing partial line when the child exits", async () => {
    const run = startShim(`
process.stdout.write(${JSON.stringify(KIMI_BUSY_LINE)});
process.stdin.on("data", () => {});
process.stdin.on("end", () => process.exit(0));
`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    run.shim.stdin.end();
    await run.exit;
    const lines = run.stdoutLines();
    expect(lines).toHaveLength(1);
    expect((JSON.parse(lines[0]!) as { error: { code: number } }).error.code).toBe(-32003);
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
      ["-e", KIMI_BUSY_SHIM_PROGRAM, "--", "definitely-not-a-real-binary-bb-kimi"],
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

describe("routeKimiLaunchesThroughBusyShim", () => {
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
      const wrapped = routeKimiLaunchesThroughBusyShim(inner);
      wrapped.handleLine(sessionLine(method, launchSpec({ cwd: "/repo" })));

      const spec = forwardedSpec();
      expect(spec.command).toBe(process.execPath);
      expect(spec.args).toEqual(["-e", KIMI_BUSY_SHIM_PROGRAM, "--", "kimi", "acp"]);
      expect(spec.env).toEqual({ KIMI_FLAG: "1" });
      expect(spec.cwd).toBe("/repo");
      expect(spec.displayName).toBe("Kimi Code");
    },
  );

  it.each(["provider/health", "provider/usage", "provider/installation/status", "initialize"])(
    "leaves %s launch specs untouched so maintenance probes the real binary",
    (method) => {
      const wrapped = routeKimiLaunchesThroughBusyShim(inner);
      const line = sessionLine(method, launchSpec());
      wrapped.handleLine(line);
      expect(innerLines).toEqual([line]);
    },
  );

  it("forwards lines without launch specs by reference", () => {
    const wrapped = routeKimiLaunchesThroughBusyShim(inner);
    const line = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/stop", params: {} });
    wrapped.handleLine(line);
    expect(innerLines[0]).toBe(line);
  });

  it("never rewrites the same launch spec twice", () => {
    const wrapped = routeKimiLaunchesThroughBusyShim(inner);
    wrapped.handleLine(sessionLine("thread/start", launchSpec()));
    const once = innerLines[0]!;
    wrapped.handleLine(once);
    expect(innerLines[1]).toBe(once);
  });

  it("skips launch specs that select models or permissions through the CLI", () => {
    const wrapped = routeKimiLaunchesThroughBusyShim(inner);
    const line = sessionLine(
      "thread/start",
      launchSpec({ modelCli: { listArgs: ["models"], primaryModels: [] } }),
    );
    wrapped.handleLine(line);
    expect(innerLines).toEqual([line]);
  });

  it("passes malformed lines through untouched", () => {
    const wrapped = routeKimiLaunchesThroughBusyShim(inner);
    wrapped.handleLine("not json with acpLaunchSpec inside");
    expect(innerLines).toEqual(["not json with acpLaunchSpec inside"]);
  });

  it("is disabled by the enabled:false option", () => {
    const wrapped = routeKimiLaunchesThroughBusyShim(inner, { enabled: false });
    const line = sessionLine("thread/start", launchSpec());
    wrapped.handleLine(line);
    expect(innerLines).toEqual([line]);
  });
});
