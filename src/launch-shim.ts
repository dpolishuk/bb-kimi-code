// Shared launch-spec routing for the plugin's wire shim. Session-creating
// bridge requests carry the agent launch spec; the router rewrites it so the
// agent runs behind a self-contained `node -e` wire normalizer. Enrolled
// hosts receive only the bundled host artifact, so the shim program travels
// inside it and argv carries the original launch command. `launchArgs` are
// static tokens inserted between `--` and the original command (the wire shim
// passes its per-transform kill-switch flags there, so the agent child's env
// stays untouched).

type BridgeLike = {
  handleLine: (line: string) => void;
};

interface LaunchShimOptions {
  launchArgs?: string[];
}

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

export function routeKimiLaunchesThroughProgram<B extends BridgeLike>(
  bridge: B,
  program: string,
  options: LaunchShimOptions = {},
): B {
  return {
    ...bridge,
    handleLine(line: string) {
      bridge.handleLine(rewriteSessionLaunchLine(line, program, options.launchArgs ?? []));
    },
  } as B;
}

function rewriteSessionLaunchLine(line: string, program: string, launchArgs: string[]): string {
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
  if (!rewriteLaunchSpecs(message.params, program, launchArgs)) {
    return line;
  }
  return JSON.stringify(message);
}

function rewriteLaunchSpecs(value: unknown, program: string, launchArgs: string[]): boolean {
  if (Array.isArray(value)) {
    let changed = false;
    for (const entry of value) {
      changed = rewriteLaunchSpecs(entry, program, launchArgs) || changed;
    }
    return changed;
  }
  if (!isRecord(value)) {
    return false;
  }
  let changed = false;
  for (const [key, entry] of Object.entries(value)) {
    if (key === "acpLaunchSpec" && isRecord(entry)) {
      changed = rewriteLaunchSpec(entry, program, launchArgs) || changed;
      continue;
    }
    changed = rewriteLaunchSpecs(entry, program, launchArgs) || changed;
  }
  return changed;
}

function rewriteLaunchSpec(spec: Record<string, unknown>, program: string, launchArgs: string[]): boolean {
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
  if (args[0] === "-e" && args[1] === program) {
    return false;
  }
  const originalCommand = spec.command;
  spec.command = process.execPath;
  if (process.versions.electron !== undefined) {
    // In the bb desktop app process.execPath is the Electron launcher, which
    // ignores \`-e\` and starts the app unless ELECTRON_RUN_AS_NODE=1. The host
    // merges spec.env over its own scrubbed env, so only this key is added.
    spec.env = { ...(isRecord(spec.env) ? spec.env : {}), ELECTRON_RUN_AS_NODE: "1" };
  }
  spec.args = ["-e", program, "--", ...launchArgs, originalCommand, ...args];
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}