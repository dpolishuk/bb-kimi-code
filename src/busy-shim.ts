// Kimi's acp-server rejects a prompt on a busy session with a JSON-RPC error
// `{ code: -32600, message: "Invalid request: another turn is already in
// progress", data: { code: "turn.agent_busy" } }` (probed on kimi 2.7.3, kept
// by Kimi PR #5447). The pinned SDK ACP bridge retries a rejected prompt only
// for `-32003` + `data.reason: "session_busy"`, so the Kimi shape used to kill
// the turn instantly: bb accepted the input, kimi never queued it, and the
// thread showed a dead turn while autonomous/background work was still
// running. No published SDK exposes a busy-classification hook (checked
// 0.6.138 through 0.6.231), so the plugin normalizes the wire at its own
// process boundary: the launch spec is routed through a `node -e` shim that
// spawns the real agent and rewrites exactly that error shape to the SDK's
// session_busy contract. The SDK then applies its bounded wait/retry — input
// is accepted once, retries only re-send the prompt kimi explicitly refused
// to queue, and stop/cancel checks stay in the SDK loop. Ambiguous outcomes
// (a bare end_turn with no updates) are results, not errors, and are never
// retried.

type BridgeLike = {
  handleLine: (line: string) => void;
};

interface BusyShimOptions {
  enabled?: boolean;
}

// Plain-JS CommonJS program executed as `node -e <program> -- <command>
// <args...>`. Self-contained on purpose: enrolled hosts receive only the
// bundled host artifact, so the shim cannot import plugin files; argv carries
// the original launch command. Kept free of backticks and `${` so it can live
// in a String.raw template.
export const KIMI_BUSY_SHIM_PROGRAM = String.raw`
"use strict";
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");

const argv = process.argv.slice(1);
if (argv[0] === "--") argv.shift();
const command = argv[0];
const commandArgs = argv.slice(1);
if (!command) {
  process.stderr.write("bb-kimi busy shim: no agent command given\n");
  process.exit(2);
}

const child = spawn(command, commandArgs, {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});

child.on("error", (error) => {
  process.stderr.write("bb-kimi busy shim: cannot run " + command + ": " + error.message + "\n");
  process.exit(1);
});
process.stdout.on("error", () => {
  try { child.kill("SIGTERM"); } catch (killError) {}
  process.exit(1);
});

function translate(line) {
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

const decoder = new StringDecoder("utf8");
let pending = "";

child.stdout.on("data", (chunk) => {
  pending += decoder.write(chunk);
  let index = pending.indexOf("\n");
  while (index !== -1) {
    const line = pending.slice(0, index);
    pending = pending.slice(index + 1);
    if (!process.stdout.write(translate(line) + "\n")) {
      child.stdout.pause();
      process.stdout.once("drain", () => child.stdout.resume());
    }
    index = pending.indexOf("\n");
  }
});

child.stderr.pipe(process.stderr);
process.stdin.pipe(child.stdin);
child.stdin.on("error", () => {});

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    try { child.kill(signal); } catch (killError) {}
  });
}

child.on("close", (code, signal) => {
  pending += decoder.end();
  const rest = pending;
  pending = "";
  const fallback = setTimeout(() => process.exit(code === null ? 1 : code), 1000);
  process.stdout.write(rest === "" ? "" : translate(rest), () => {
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

const SESSION_LAUNCH_METHODS = new Set([
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
  "turn/steer",
]);

// Launch specs carrying these fields build the child argv outside `args`
// (model/permission/reasoning CLI selection), so wrapping `command` would
// reorder that argv. Kimi's spec uses none of them; skip defensively.
const CLI_SELECTED_FIELDS = ["modelCli", "reasoningCli", "permissionCli"];

export function routeKimiLaunchesThroughBusyShim<B extends BridgeLike>(
  bridge: B,
  options: BusyShimOptions = {},
): B {
  if (options.enabled === false) {
    return bridge;
  }
  return {
    ...bridge,
    handleLine(line: string) {
      bridge.handleLine(rewriteSessionLaunchLine(line));
    },
  } as B;
}

function rewriteSessionLaunchLine(line: string): string {
  if (!line.includes("acpLaunchSpec")) {
    return line;
  }
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return line;
  }
  if (!isRecord(message) || typeof message.method !== "string") {
    return line;
  }
  if (!SESSION_LAUNCH_METHODS.has(message.method)) {
    return line;
  }
  if (!rewriteLaunchSpecs(message.params)) {
    return line;
  }
  return JSON.stringify(message);
}

function rewriteLaunchSpecs(value: unknown): boolean {
  if (Array.isArray(value)) {
    let changed = false;
    for (const entry of value) {
      changed = rewriteLaunchSpecs(entry) || changed;
    }
    return changed;
  }
  if (!isRecord(value)) {
    return false;
  }
  let changed = false;
  for (const [key, entry] of Object.entries(value)) {
    if (key === "acpLaunchSpec" && isRecord(entry)) {
      changed = rewriteLaunchSpec(entry) || changed;
      continue;
    }
    changed = rewriteLaunchSpecs(entry) || changed;
  }
  return changed;
}

function rewriteLaunchSpec(spec: Record<string, unknown>): boolean {
  if (typeof spec.command !== "string" || spec.command === "") {
    return false;
  }
  const args = spec.args;
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
    return false;
  }
  if (CLI_SELECTED_FIELDS.some((field) => spec[field] !== undefined)) {
    return false;
  }
  if (args[0] === "-e" && args[1] === KIMI_BUSY_SHIM_PROGRAM) {
    return false;
  }
  const originalCommand = spec.command;
  spec.command = process.execPath;
  spec.args = ["-e", KIMI_BUSY_SHIM_PROGRAM, "--", originalCommand, ...args];
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
