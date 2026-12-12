// Older bb hosts (0.51.0 and earlier) send a managed worktree's shared Git
// metadata as `providerOptions.additionalWorkspaceWriteRoots`, including
// plain files such as `.git/packed-refs`. Without an explicit
// `additionalDirectories` the SDK's ACP bridge falls back to those write roots
// and forwards them as ACP `additionalDirectories`, and Kimi rejects the
// session ("workspace.additional_dir must exist and be a directory", #19).
// bb >= 0.52.0 sends `additionalDirectories` separately (get-bb/bb#8612), so
// this router only fills it in when the host left it out. The write roots stay
// untouched: they scope `fs/write_text_file`, which may legitimately write
// `packed-refs`.

import { statSync } from "node:fs";

type BridgeLike = {
  handleLine: (line: string) => void;
};

const SESSION_METHODS = new Set([
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
  "turn/steer",
]);

export function keepOnlyExistingAdditionalDirectories<B extends BridgeLike>(bridge: B): B {
  return {
    ...bridge,
    handleLine(line: string) {
      bridge.handleLine(rewriteLine(line));
    },
  } as B;
}

function rewriteLine(line: string): string {
  if (!line.includes("additionalWorkspaceWriteRoots")) {
    return line;
  }
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return line;
  }
  if (!isRecord(message) || typeof message.method !== "string" || !SESSION_METHODS.has(message.method)) {
    return line;
  }
  return fillAdditionalDirectories(message.params) ? JSON.stringify(message) : line;
}

function fillAdditionalDirectories(value: unknown): boolean {
  if (Array.isArray(value)) {
    let changed = false;
    for (const entry of value) {
      changed = fillAdditionalDirectories(entry) || changed;
    }
    return changed;
  }
  if (!isRecord(value)) {
    return false;
  }
  const roots = value.additionalWorkspaceWriteRoots;
  if (
    value.additionalDirectories === undefined &&
    Array.isArray(roots) &&
    roots.every((root) => typeof root === "string")
  ) {
    value.additionalDirectories = roots.filter(isExistingDirectory);
    return true;
  }
  let changed = false;
  for (const entry of Object.values(value)) {
    changed = fillAdditionalDirectories(entry) || changed;
  }
  return changed;
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
