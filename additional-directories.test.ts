import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { keepOnlyExistingAdditionalDirectories } from "./src/additional-directories.js";

// bb 0.51.0 and older hosts send only `additionalWorkspaceWriteRoots`, which
// includes Git metadata *files* of a managed worktree (`.git/packed-refs`).
// The SDK falls back to those roots as ACP `additionalDirectories`, and Kimi
// aborts session creation on any entry that is not an existing directory
// (#19). bb >= 0.52.0 sends `additionalDirectories` itself (get-bb/bb#8612).
describe("keepOnlyExistingAdditionalDirectories", () => {
  const innerLines: string[] = [];
  const inner = {
    handleLine(line: string) {
      innerLines.push(line);
    },
  };
  let root: string;
  let gitDir: string;
  let packedRefs: string;
  let missing: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "kimi-additional-dirs-"));
    gitDir = join(root, "repo", ".git");
    mkdirSync(join(gitDir, "refs"), { recursive: true });
    packedRefs = join(gitDir, "packed-refs");
    writeFileSync(packedRefs, "");
    missing = join(gitDir, "packed-refs.lock");
  });

  afterEach(() => {
    innerLines.length = 0;
    rmSync(root, { recursive: true, force: true });
  });

  function line(method: string, providerOptions: Record<string, unknown>): string {
    return JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method,
      params: { threadId: "thr_1", cwd: "/repo", options: { providerOptions } },
    });
  }

  function forwardedProviderOptions(): Record<string, unknown> {
    expect(innerLines).toHaveLength(1);
    const message = JSON.parse(innerLines[0]!) as {
      params: { options: { providerOptions: Record<string, unknown> } };
    };
    return message.params.options.providerOptions;
  }

  it.each(["thread/start", "thread/resume", "thread/fork", "turn/start", "turn/steer"])(
    "derives additionalDirectories from the write roots on %s, dropping files and missing paths",
    (method) => {
      const wrapped = keepOnlyExistingAdditionalDirectories(inner);
      const refs = join(gitDir, "refs");
      wrapped.handleLine(
        line(method, {
          acpDialect: "kimi",
          additionalWorkspaceWriteRoots: [refs, packedRefs, missing, gitDir],
        }),
      );

      const options = forwardedProviderOptions();
      expect(options.additionalDirectories).toEqual([refs, gitDir]);
      // Write scope stays intact: fs/write_text_file may still touch packed-refs.
      expect(options.additionalWorkspaceWriteRoots).toEqual([refs, packedRefs, missing, gitDir]);
      expect(options.acpDialect).toBe("kimi");
    },
  );

  it("sends an empty additionalDirectories when no write root is a directory", () => {
    const wrapped = keepOnlyExistingAdditionalDirectories(inner);
    wrapped.handleLine(line("thread/start", { additionalWorkspaceWriteRoots: [packedRefs] }));
    expect(forwardedProviderOptions().additionalDirectories).toEqual([]);
  });

  it("leaves an explicit additionalDirectories from a newer host untouched", () => {
    const wrapped = keepOnlyExistingAdditionalDirectories(inner);
    const original = line("thread/start", {
      additionalWorkspaceWriteRoots: [packedRefs],
      additionalDirectories: [join(gitDir, "refs")],
    });
    wrapped.handleLine(original);
    expect(innerLines).toEqual([original]);
  });

  it.each(["provider/health", "provider/usage", "initialize"])(
    "leaves %s lines untouched",
    (method) => {
      const wrapped = keepOnlyExistingAdditionalDirectories(inner);
      const original = line(method, { additionalWorkspaceWriteRoots: [packedRefs] });
      wrapped.handleLine(original);
      expect(innerLines).toEqual([original]);
    },
  );

  it("forwards lines without write roots and malformed lines by reference", () => {
    const wrapped = keepOnlyExistingAdditionalDirectories(inner);
    const plain = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/stop", params: {} });
    wrapped.handleLine(plain);
    wrapped.handleLine("not json mentioning additionalWorkspaceWriteRoots");
    expect(innerLines[0]).toBe(plain);
    expect(innerLines[1]).toBe("not json mentioning additionalWorkspaceWriteRoots");
  });

  it("ignores non-string write root entries instead of throwing", () => {
    const wrapped = keepOnlyExistingAdditionalDirectories(inner);
    const original = line("thread/start", { additionalWorkspaceWriteRoots: [42, null] });
    wrapped.handleLine(original);
    expect(innerLines).toEqual([original]);
  });
});
