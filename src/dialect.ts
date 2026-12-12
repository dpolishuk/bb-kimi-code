import { experimental_downloadedInstallerCommand as downloadedInstallerCommand } from "@get-bb/plugin-sdk/provider-bridge";
import type { AcpClassifiedToolCall, AcpDialect, AcpToolCallUpdateEvent } from "@get-bb/plugin-sdk/provider-bridge/acp-next";

import { readKimiAccountFromDisk } from "./kimi-account.js";
import { createKimiCommandNormalizer, normalizeKimiToolCallEvent } from "./kimi-command-echo.js";
import { readKimiUsage } from "./kimi-usage.js";

// kimi emits its Agent and AgentSwarm tools over ACP as kind "other" with the
// tool name in the title: "Agent" / "AgentSwarm" at open, then "Launching
// <type> agent: <description>" for foreground or "Launching background <type>
// agent: <description>" for run_in_background launches (binary-verified
// 2026-12-05 on 2.7.3 and 2.9.0: the prefix is "Launching background" when
// args.run_in_background === true) / "Launching agent swarm: <description>" on
// the in_progress update whose rawInput carries { prompt, description,
// run_in_background } / { description, prompt_template, items } (live recordings
// 2026-10-23/24, kimi-live.delegation.test.ts and kimi-live.swarm.test.ts;
// background launch title live-captured 2026-12-05 on kimi 2.9.0).
// kimi sends no _meta tool identity, so the title is the only identity signal.
const KIMI_AGENT_OPEN_TITLE = "Agent";
const KIMI_SWARM_OPEN_TITLE = "AgentSwarm";
const KIMI_AGENT_LAUNCH_TITLE = /^Launching (?:background )?(\w+) agent: (.+)$/;
const KIMI_SWARM_LAUNCH_TITLE = /^Launching agent swarm: (.+)$/;

function readRawInputField(rawInput: unknown, field: string): unknown {
  if (typeof rawInput !== "object" || rawInput === null) {
    return undefined;
  }
  return (rawInput as Record<string, unknown>)[field];
}

function readAgentDescription(rawInput: unknown): string | undefined {
  const description = readRawInputField(rawInput, "description");
  return typeof description === "string" && description.trim() !== ""
    ? description
    : undefined;
}

function readSwarmDetail(rawInput: unknown): string | undefined {
  const items = readRawInputField(rawInput, "items");
  if (!Array.isArray(items)) {
    return undefined;
  }
  return `${items.length} ${items.length === 1 ? "task" : "tasks"}`;
}

function classifyKimiAgentToolCall(
  event: AcpToolCallUpdateEvent,
): AcpClassifiedToolCall | undefined {
  const title = event.title;
  if (title === undefined) {
    return undefined;
  }
  const agentLaunch = KIMI_AGENT_LAUNCH_TITLE.exec(title);
  const swarmLaunch = KIMI_SWARM_LAUNCH_TITLE.exec(title);
  const isAgent = title === KIMI_AGENT_OPEN_TITLE || agentLaunch !== null;
  const isSwarm = title === KIMI_SWARM_OPEN_TITLE || swarmLaunch !== null;
  if (!isAgent && !isSwarm) {
    return undefined;
  }
  const label =
    readAgentDescription(event.rawInput) ??
    agentLaunch?.[2] ??
    swarmLaunch?.[1] ??
    title;
  const detail = isSwarm
    ? readSwarmDetail(event.rawInput)
    : agentLaunch?.[1];
  if (isSwarm) {
    const items = readRawInputField(event.rawInput, "items");
    const labels = Array.isArray(items) ? items.map(String) : [];
    const taskStatus =
      event.status === "failed"
        ? "failed"
        : event.status === "completed"
          ? "completed"
          : "running";
    const agentState =
      event.status === "failed"
        ? "failed"
        : event.status === "completed"
          ? "done"
          : "queued";
    return {
      item: {
        type: "backgroundTask",
        familyId: `agent-swarm-${event.toolCallId}`,
        taskType: "agent_swarm",
        description: label,
        status: taskStatus === "running" ? "pending" : taskStatus,
        taskStatus,
        skipTranscript: false,
        workflow: {
          phases: [{ index: 0, title: "Swarm" }],
          agents: labels.map((itemLabel, index) => ({
            index,
            label: itemLabel,
            state: agentState,
            attempt: 0,
            cached: false,
            lastProgressAt: Date.now(),
            model: "kimi",
          })),
        },
      },
      presentation: {
        label: { pending: "Running subagent", completed: "Subagent finished" },
        icon: { glyph: "UserRound" },
        title: label,
        ...(detail === undefined ? {} : { detail }),
      },
    };
  }
  const background =
    readRawInputField(event.rawInput, "run_in_background") === true;
  return {
    item: {
      type: "delegation",
      childRef: event.toolCallId,
      label,
      background,
    },
    presentation: {
      label: background
        ? { pending: "Launching subagent", completed: "Launched subagent" }
        : { pending: "Running subagent", completed: "Subagent finished" },
      icon: { glyph: "UserRound" },
      title: label,
      ...(detail === undefined ? {} : { detail }),
    },
  };
}

// #6: kimi announces Glob/Grep as ACP kind "read" titled with the bare tool
// name, then the in_progress update that carries rawInput retitles the call
// "Searching <pattern>" (Glob) or "Searching for '<pattern>' in <path>"
// (Grep). kimi also lists the search root in `locations`, so the SDK reads the
// call as a fileRead of that directory and the row shows the directory name
// instead of the pattern (live-captured on kimi 2.10.0, 2026-12-12). Once the
// arguments are known the dialect presents these calls as bb searches.
const KIMI_GLOB_TITLE = /^Searching (?!for ')/;
const KIMI_GREP_TITLE = /^Searching for '/;

function readRawInputString(rawInput: unknown, field: string): string | undefined {
  const value = readRawInputField(rawInput, field);
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function classifyKimiSearchToolCall(
  event: AcpToolCallUpdateEvent,
): AcpClassifiedToolCall | undefined {
  const title = event.title;
  if (title === undefined) {
    return undefined;
  }
  const isGlob = title === "Glob" || KIMI_GLOB_TITLE.test(title);
  const isGrep = title === "Grep" || KIMI_GREP_TITLE.test(title);
  if (!isGlob && !isGrep) {
    return undefined;
  }
  const pattern = readRawInputString(event.rawInput, "pattern");
  if (pattern === undefined) {
    return undefined;
  }
  const path = readRawInputString(event.rawInput, "path");
  const glob = isGrep ? readRawInputString(event.rawInput, "glob") : undefined;
  const detail =
    glob !== undefined && path !== undefined
      ? `${glob} in ${path}`
      : (glob ?? path);
  return {
    item: {
      type: "search",
      mode: isGlob ? "path" : "content",
      query: pattern,
      ...(path === undefined ? {} : { path }),
    },
    presentation: {
      label: isGlob
        ? { pending: "Finding files", completed: "Found files" }
        : { pending: "Searching files", completed: "Searched files" },
      icon: { glyph: isGlob ? "FolderOpen" : "Search" },
      title: pattern,
      ...(detail === undefined ? {} : { detail }),
    },
  };
}

// Kimi Code CLI maintenance facts, verified 2026-10-20 against CLI 2.2.0:
// - install: official script (macOS/Linux) or PowerShell script (Windows);
//   there is no official npm package for the 2.x single-binary CLI.
// - account: OAuth credentials or a configured provider api_key prove
//   sign-in; no email is readable locally (the JWT carries no email claim).
// - usage: account quota comes from the OAuth endpoint in kimi-usage.ts;
//   session token usage stays available in-thread via /usage.
export const kimiAcpDialect: AcpDialect = {
  id: "kimi",
  classifyToolCall: (event) =>
    classifyKimiAgentToolCall(event) ?? classifyKimiSearchToolCall(event),
  normalizeCommandEvent: createKimiCommandNormalizer(),
  normalizeToolCallEvent: normalizeKimiToolCallEvent,
  maintenance: {
    loginCommand: "kimi login",
    installer() {
      return downloadedInstallerCommand(
        "https://code.kimi.com/kimi-code/install.sh",
        { powershellUrl: "https://code.kimi.com/kimi-code/install.ps1" },
      );
    },
    readAccount() {
      return readKimiAccountFromDisk();
    },
    readUsage() {
      return readKimiUsage();
    },
  },
};
