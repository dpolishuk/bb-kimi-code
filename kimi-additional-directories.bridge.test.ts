import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { afterEach, beforeEach, expect, it } from "vitest";

import { experimental_providerBridge } from "./host.js";

// Real-bridge coverage for #19: a bb 0.51.0 host sends a managed worktree's
// Git metadata (including the FILE .git/packed-refs) only as
// additionalWorkspaceWriteRoots. The SDK falls back to those roots for ACP
// additionalDirectories, and Kimi aborts on non-directory entries. A fake ACP
// agent records the session/new params the composed plugin bridge really sends.

const FAKE_AGENT_PATH = fileURLToPath(new URL("./fixtures/fake-kimi-acp.mjs", import.meta.url));

const EXECUTION_OPTIONS = {
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
};

let tempDir: string;
let workspaceDir: string;
let gitDir: string;
let sessionNewLog: string;
let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
let startedThreads: Array<{ threadId: string; providerThreadId: string }>;
let requestId: number;

beforeEach(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "bb-kimi-additional-dirs-"));
  workspaceDir = join(tempDir, "worktree");
  gitDir = join(tempDir, "repo", ".git");
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(join(gitDir, "refs"), { recursive: true });
  mkdirSync(join(gitDir, "objects"), { recursive: true });
  writeFileSync(join(gitDir, "packed-refs"), "");
  sessionNewLog = join(tempDir, "session-new.log");
  harness = createBridgeJsonRpcTestHarness(experimental_providerBridge.handleLine);
  startedThreads = [];
  requestId = 1;
  harness.sendRequest(requestId, "initialize", {
    protocolVersion: 2,
    client: { name: "vitest", version: "0.0.0" },
    grammarVersions: [3, 3],
  });
  expect((await harness.waitForResponse(requestId)).error).toBeUndefined();
});

afterEach(async () => {
  for (const thread of startedThreads.splice(0)) {
    requestId += 1;
    harness.sendRequest(requestId, "thread/stop", {
      threadId: thread.threadId,
      providerThreadId: thread.providerThreadId,
      intent: "release",
      activeTurnId: null,
    });
    await harness.waitForResponse(requestId).catch(() => undefined);
  }
  harness.restore();
  rmSync(tempDir, { recursive: true, force: true });
});

async function startThread(providerOptions: Record<string, unknown>): Promise<void> {
  const threadId = "thr_adddirs_" + process.pid + "_" + Date.now();
  requestId += 1;
  harness.sendRequest(requestId, "thread/start", {
    threadId,
    cwd: workspaceDir,
    options: {
      ...EXECUTION_OPTIONS,
      providerOptions: {
        acpDialect: "kimi",
        acpLaunchSpec: {
          displayName: "Fake Kimi",
          command: process.execPath,
          args: [FAKE_AGENT_PATH],
          env: { FAKE_KIMI_SESSION_NEW_LOG: sessionNewLog },
        },
        ...providerOptions,
      },
    },
    instructionMode: "append",
  });
  const response = await harness.waitForResponse(requestId);
  expect(response.error).toBeUndefined();
  startedThreads.push({
    threadId,
    providerThreadId: (response.result as { providerThreadId: string }).providerThreadId,
  });
}

function sessionNewParams(): { additionalDirectories?: string[] } {
  expect(existsSync(sessionNewLog)).toBe(true);
  const lines = readFileSync(sessionNewLog, "utf8").split("\n").filter((line) => line !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as { additionalDirectories?: string[] };
}

it("never sends a Git metadata file as ACP additionalDirectories when the host only sends write roots", async () => {
  const refs = join(gitDir, "refs");
  const objects = join(gitDir, "objects");
  await startThread({
    additionalWorkspaceWriteRoots: [objects, refs, join(gitDir, "packed-refs"), join(gitDir, "packed-refs.lock")],
  });

  expect(sessionNewParams().additionalDirectories).toEqual([objects, refs]);
});

it("uses the additionalDirectories a newer host sends as is", async () => {
  const refs = join(gitDir, "refs");
  await startThread({
    additionalWorkspaceWriteRoots: [refs, join(gitDir, "packed-refs")],
    additionalDirectories: [workspaceDir, refs],
  });

  // The SDK drops cwd itself.
  expect(sessionNewParams().additionalDirectories).toEqual([refs]);
});
