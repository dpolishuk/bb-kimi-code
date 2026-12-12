import { readFileSync } from "node:fs";

import { experimental_assembleCapturedThreadEvents as assembleCapturedThreadEvents } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { describe, expect, it } from "vitest";

// Committed replay fixture: the bridge's outbound notifications from a real
// `kimi acp` 2.9.0 turn whose background subagent wrote a file (recorded by
// kimi-live.fs-write.test.ts with BB_KIMI_FIXTURE_RECORD; workspace path,
// thread id and session id redacted). The autonomous fs/write arrived with no
// open turn; the plugin's fs-write shim wrapped it in a synthesized edit
// tool_call, so the real delta assembler must attribute a native fileChange
// to a bounded turn — the thread-scoped provider/unhandled fallback observed
// on bb thread thr_n2k3j2q4y9 must not appear.
const fixture = readFileSync("recordings/autonomous-fs-write.ndjson", "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));

const WRITE_PATH = "/tmp/bb-kimi-fixture/bg-note.txt";

describe("the recorded autonomous fs-write session", () => {
  const events = assembleCapturedThreadEvents(fixture, "kimi-code");

  it("assembles the fixture into timeline events", () => {
    expect(events.length).toBeGreaterThan(0);
  });

  it("attributes the autonomous write to a bounded turn as a native fileChange", () => {
    const changes = events.filter((event) => {
      if (event.type !== "item/completed") {
        return false;
      }
      const item = event.item as { type?: string; changes?: Array<{ path?: string }> } | undefined;
      return (
        item?.type === "fileChange" &&
        (item.changes ?? []).some((change) => change.path === WRITE_PATH)
      );
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ scope: { kind: "turn" } });
  });

  it("never exposes the successful write as provider/unhandled", () => {
    const unhandled = events.filter(
      (event) => event.type === "provider/unhandled" && event.rawType === "acp/fs/write",
    );
    expect(unhandled).toHaveLength(0);
  });

  it("leaves no synthetic turn running", () => {
    const started = events.filter((event) => event.type === "turn/started").length;
    const completed = events.filter((event) => event.type === "turn/completed").length;
    expect(started).toBe(completed);
  });
});