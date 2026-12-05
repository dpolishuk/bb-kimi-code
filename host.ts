import { experimental_acpProviderBridge as acpProviderBridge, experimental_registerAcpDialect as registerAcpDialect } from "@get-bb/plugin-sdk/provider-bridge/acp-next";

import { suppressHarnessAgentTitlesOnBridge } from "./src/agent-title-filter.js";
import { routeKimiLaunchesThroughBusyShim } from "./src/busy-shim.js";
import { kimiAcpDialect } from "./src/dialect.js";
import { routeKimiLaunchesThroughFsWriteShim } from "./src/fs-write-shim.js";
import { routeKimiLaunchesThroughLiveOutputShim } from "./src/live-output-shim.js";
import { mapPlanPromptMode } from "./src/prompt-mode.js";
import { gateQuotaExhaustedTurns } from "./src/quota-gate.js";

registerAcpDialect(kimiAcpDialect);

// `provider-bridge/acp-next` is the fuller ACP bridge in SDK 0.6.x: unlike
// `/acp` it publishes `bb/provider-commands` and `bb/session-options` thread
// state and wires dialect maintenance. It is marked a deprecated alias of
// `/acp` in newer bb docs; if a future SDK merges the entrypoints, switch the
// import back to `/acp` and re-run the live tests.
//
// The busy shim routes the agent launch through a `node -e` wire
// normalizer: kimi rejects a prompt on a busy session with -32600 +
// data.code "turn.agent_busy", which the pinned SDK does not retry (it only
// retries -32003 session_busy). The shim rewrites exactly that shape so the
// SDK's bounded busy wait/retry keeps the turn open while autonomous or
// background work finishes; ambiguous bare end_turn replies are never
// resent. BB_KIMI_BUSY_SHIM=0 disables it (tests, recordings).
//
// The fs-write shim normalizes the other direction of the same wire: kimi
// delegates file writes via fs/write_text_file, and an autonomous write (a
// background subagent's edit) arrives with no open turn, which the pinned SDK
// downgrades to thread-scoped provider/unhandled even though the file was
// written. The shim wraps such a write in a synthesized edit tool_call
// carrying the real path, so the SDK opens a bounded agent turn and merges
// the write into a native fileChange through its own merge logic; failed
// writes close as failed fileChanges. BB_KIMI_FS_WRITE_SHIM=0 disables it
// (tests, recordings).
//
// The live-output shim normalizes Kimi 2.9.0's #5525 live command output:
// with no client terminal capability (the SDK advertises terminal: false) a
// running command's cumulative output arrives as tool_call_update
// notifications with NO status field, which the pinned SDK (0.6.138 through
// 0.6.231) only surfaces when the update itself says "in_progress" — so the
// snapshots were suppressed mid-turn and bb showed output only after the
// command ended. The shim adds status "in_progress" to exactly that shape
// (status-less tool_call_update with a text content part); the SDK's own
// command.outputSnapshot + cumulative-diff machinery then streams the output
// live without duplicating the final result. BB_KIMI_LIVE_OUTPUT_SHIM=0
// disables it (tests, recordings).
//
// The composed launch spec is `node -e <busy> -- node -e <fs-write> -- node
// -e <live-output> -- kimi acp`: the agent's wire passes through the
// live-output shim first, then the fs-write shim, then the busy shim, before
// the SDK.
//
// The quota gate checks turn/start against Kimi's usage windows: kimi's
// acp-server answers a quota-exhausted (429) prompt with a bare end_turn and
// no updates, which bb renders as an inexplicable empty turn. While a window
// is fully spent the gate fails the turn fast with a typed rateLimited
// recovery hint instead. BB_KIMI_QUOTA_GATE=0 disables it (tests, recordings).
//
// The outermost filter drops Kimi's replaceable agent title when it comes
// from BB's harness-instruction prefix. BB then keeps its generated title or
// user-prompt fallback; genuine Kimi-generated titles pass through unchanged.
export const experimental_providerBridge = suppressHarnessAgentTitlesOnBridge(
  gateQuotaExhaustedTurns(
    mapPlanPromptMode(
      routeKimiLaunchesThroughLiveOutputShim(
        routeKimiLaunchesThroughFsWriteShim(
          routeKimiLaunchesThroughBusyShim(acpProviderBridge, {
            enabled: process.env.BB_KIMI_BUSY_SHIM !== "0",
          }),
          { enabled: process.env.BB_KIMI_FS_WRITE_SHIM !== "0" },
        ),
        { enabled: process.env.BB_KIMI_LIVE_OUTPUT_SHIM !== "0" },
      ),
    ),
    { enabled: process.env.BB_KIMI_QUOTA_GATE !== "0" },
  ),
);
