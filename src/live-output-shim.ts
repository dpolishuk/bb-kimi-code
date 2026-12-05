// Kimi 2.9.0 streams a running command's output to editors that offer no
// terminal capability (PR #5525; the pinned SDK advertises `terminal: false`)
// as `tool_call_update` notifications whose content is the cumulative output —
// with NO status field. The pinned SDK translator only takes its
// `command.outputSnapshot` branch when the update itself carries
// `status: "in_progress"` (provider-bridge-acp-next.js, checked 0.6.138 and
// 0.6.231 — no published SDK accepts the status-less shape, and there is no
// dialect hook that could add it), so the snapshots fell into the generic
// progress path and were suppressed mid-turn: bb showed a long command's
// output only after the command ended. No SDK upgrade fixes this, so the
// plugin normalizes the wire at its own process boundary: this shim rewrites
// exactly the #5525 shape — a `session/update` notification whose update is a
// `tool_call_update` with no `status` and at least one text content part —
// adding `status: "in_progress"`. The SDK's own machinery then does the rest:
// the kimi dialect's command normalizer still strips argument echo, the
// translator emits `command.outputSnapshot`, and the assembler diffs the
// cumulative snapshots into incremental `item/commandExecution/outputDelta`
// events, so the final result is not duplicated. Every other byte passes
// through unchanged; synthesized fs-write shim calls always carry a status and
// are unaffected, and replayed history never reaches the delta translator.

import { routeKimiLaunchesThroughProgram } from "./launch-shim.js";

type BridgeLike = {
  handleLine: (line: string) => void;
};

interface LiveOutputShimOptions {
  enabled?: boolean;
}

// Plain-JS CommonJS program executed as `node -e <program> -- <command>
// <args...>`. Self-contained on purpose: enrolled hosts receive only the
// bundled host artifact, so the shim cannot import plugin files; argv carries
// the original launch command. Kept free of backticks and `${` so it can live
// in a String.raw template.
export const KIMI_LIVE_OUTPUT_SHIM_PROGRAM = String.raw`
"use strict";
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");

const argv = process.argv.slice(1);
if (argv[0] === "--") argv.shift();
const command = argv[0];
const commandArgs = argv.slice(1);
if (!command) {
  process.stderr.write("bb-kimi live-output shim: no agent command given\n");
  process.exit(2);
}

const child = spawn(command, commandArgs, {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});

child.on("error", (error) => {
  process.stderr.write("bb-kimi live-output shim: cannot run " + command + ": " + error.message + "\n");
  process.exit(1);
});
process.stdout.on("error", () => {
  try { child.kill("SIGTERM"); } catch (killError) {}
  process.exit(1);
});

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

function translate(line) {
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

export function routeKimiLaunchesThroughLiveOutputShim<B extends BridgeLike>(
  bridge: B,
  options: LiveOutputShimOptions = {},
): B {
  return routeKimiLaunchesThroughProgram(bridge, KIMI_LIVE_OUTPUT_SHIM_PROGRAM, options);
}
