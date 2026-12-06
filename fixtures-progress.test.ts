import { readFileSync } from "node:fs";

import { experimental_assembleCapturedThreadEvents as assembleCapturedThreadEvents } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { describe, expect, it } from "vitest";

// Committed replay fixture: the bridge's outbound notifications from a real
// `kimi acp` 2.9.0 turn that ran `printf 'ready\n'; sleep 5` through the
// local model double (recorded by kimi-live.progress.test.ts with
// BB_KIMI_FIXTURE_RECORD; workspace path and session id redacted). Replaying
// it through the real delta assembler pins the #5525 live-command-output
// path — status-less tool_call_update snapshots normalized by the live-output
// shim — against SDK assembler drift: the output must stream as an
// incremental command output delta and the completed command item must carry
// the output exactly once.
const fixture = readFileSync("recordings/live-command-output.ndjson", "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));

describe("the recorded live-command-output session", () => {
  const events = assembleCapturedThreadEvents(fixture, "kimi-code");

  it("assembles the fixture into timeline events", () => {
    expect(events.length).toBeGreaterThan(0);
  });

  it("streams the running command's output as an incremental delta", () => {
    const deltas = events.filter((event) => event.type === "item/commandExecution/outputDelta");
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    expect(deltas.map((event) => String(event.delta ?? "")).join("")).toBe("ready\n");
    // The delta lands while the command item is still open.
    const firstDeltaIndex = events.findIndex((event) => event.type === "item/commandExecution/outputDelta");
    const completionIndex = events.findIndex(
      (event) =>
        event.type === "item/completed" &&
        (event.item as { type?: string } | undefined)?.type === "commandExecution",
    );
    expect(completionIndex).toBeGreaterThanOrEqual(0);
    expect(firstDeltaIndex).toBeLessThan(completionIndex);
  });

  it("completes the command item with the output exactly once", () => {
    const completion = events.find(
      (event) =>
        event.type === "item/completed" &&
        (event.item as { type?: string } | undefined)?.type === "commandExecution",
    ) as { item?: { aggregatedOutput?: string } } | undefined;
    expect(completion?.item?.aggregatedOutput).toBe("ready\n");
  });

  it("ends the turn completed with no provider error", () => {
    const completions = events.filter((event) => event.type === "turn/completed");
    expect(completions.at(-1)).toMatchObject({ status: "completed" });
    expect(events.some((event) => event.type === "provider/error")).toBe(false);
  });
});
