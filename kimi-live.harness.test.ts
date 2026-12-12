import { afterEach, expect, it } from "vitest";

import { kimiCommand, kimiLaunchSpec, probeKimiVersion } from "./kimi-live.harness.js";

// Unit coverage for the shared live-test harness (offline, no kimi binary
// needed): BB_KIMI_COMMAND must select the binary under test so the same
// focused suite can run against an isolated 2.9.0 build and the installed
// 2.7.3 without editing test files.

const ORIGINAL = process.env.BB_KIMI_COMMAND;

afterEach(() => {
  if (ORIGINAL === undefined) {
    delete process.env.BB_KIMI_COMMAND;
  } else {
    process.env.BB_KIMI_COMMAND = ORIGINAL;
  }
});

it("defaults to the installed kimi on PATH", () => {
  delete process.env.BB_KIMI_COMMAND;
  expect(kimiCommand()).toBe("kimi");
});

it("honors BB_KIMI_COMMAND as an explicit binary path", () => {
  process.env.BB_KIMI_COMMAND = "/tmp/kimi-290/kimi";
  expect(kimiCommand()).toBe("/tmp/kimi-290/kimi");
});

it("builds the ACP launch spec from the selected command and merges env", () => {
  process.env.BB_KIMI_COMMAND = "/tmp/kimi-290/kimi";
  expect(kimiLaunchSpec({ KIMI_CODE_HOME: "/tmp/home" })).toEqual({
    displayName: "Kimi Code",
    command: "/tmp/kimi-290/kimi",
    args: ["acp"],
    env: { KIMI_CODE_HOME: "/tmp/home" },
  });
});

it("probes the actual CLI version for run evidence", () => {
  // node --version prints the running node version; the probe must return it
  // trimmed so live suites can print the exact binary under test.
  expect(probeKimiVersion(process.execPath)).toBe(process.version);
});
