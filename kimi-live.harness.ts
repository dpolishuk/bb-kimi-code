import { execFileSync } from "node:child_process";

// Shared live-test harness support. BB_KIMI_COMMAND selects the kimi binary
// under test so the same focused suite can run against the installed CLI and
// an isolated newer build (for example /tmp/kimi-290/kimi) without editing
// test files; unset keeps the historical `kimi` from PATH. br-76r.1 owns the
// full rollout across every live file; this helper is the reusable piece the
// autonomous/busy/conformance/delegation suites share.

export function kimiCommand(): string {
  return process.env.BB_KIMI_COMMAND ?? "kimi";
}

export function kimiLaunchSpec(
  extraEnv: Record<string, string> = {},
): {
  displayName: string;
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  return {
    displayName: "Kimi Code",
    command: kimiCommand(),
    args: ["acp"],
    env: { ...extraEnv },
  };
}

const versionCache = new Map<string, string>();

// The exact CLI version is run evidence: every live run must record which
// binary produced it. Probed once per command via `<command> --version`.
export function probeKimiVersion(command: string = kimiCommand()): string {
  const cached = versionCache.get(command);
  if (cached !== undefined) {
    return cached;
  }
  const version = execFileSync(command, ["--version"], {
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
  versionCache.set(command, version);
  return version;
}
