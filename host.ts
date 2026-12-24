import { experimental_acpProviderBridge as acpProviderBridge, experimental_registerAcpDialect as registerAcpDialect } from "@get-bb/plugin-sdk/provider-bridge/acp-next";

import { keepOnlyExistingAdditionalDirectories } from "./src/additional-directories.js";
import { suppressHarnessAgentTitlesOnBridge } from "./src/agent-title-filter.js";
import { kimiAcpDialect } from "./src/dialect.js";
import { withKimiModelConfig } from "./src/kimi-model-config.js";
import { withKimiInstallation } from "./src/kimi-installation.js";
import { mapPlanPromptMode } from "./src/prompt-mode.js";
import { gateQuotaExhaustedTurns } from "./src/quota-gate.js";
import { routeKimiLaunchesThroughWireShim } from "./src/wire-shim.js";

registerAcpDialect(kimiAcpDialect);

// `provider-bridge/acp-next` is the fuller ACP bridge in SDK 0.6.x: unlike
// `/acp` it publishes `bb/provider-commands` and `bb/session-options` thread
// state and wires dialect maintenance. It is marked a deprecated alias of
// `/acp` in newer bb docs; if a future SDK merges the entrypoints, switch the
// import back to `/acp` and re-run the live tests.
//
// The wire shim routes the agent launch through ONE self-contained `node -e`
// wire normalizer per session (`node -e <program> -- <flags> kimi acp`),
// replacing the three nested shim processes. In a fixed internal order it
// normalizes, per agent line:
//
// 1. live output (#5525): Kimi 2.9.0 streams a running command's cumulative
//    output as status-less tool_call_update notifications (the SDK advertises
//    terminal: false), which the pinned SDK (0.6.138 through 0.6.231) only
//    surfaces when the update itself says "in_progress". The shim adds that
//    status to exactly the status-less shape with a text content part; the
//    SDK's own command.outputSnapshot + cumulative-diff machinery then
//    streams the output live without duplicating the final result.
// 2. fs-write attribution: kimi delegates file writes via fs/write_text_file,
//    and an autonomous write (a background subagent's edit) arrives with no
//    open turn, which the pinned SDK downgrades to thread-scoped
//    provider/unhandled even though the file was written. The shim wraps such
//    a write in a synthesized edit tool_call carrying the real path, so the
//    SDK opens a bounded agent turn and merges the write into a native
//    fileChange through its own merge logic; failed writes close as failed
//    fileChanges.
// 3. busy rejection: kimi rejects a prompt on a busy session with -32600 +
//    data.code "turn.agent_busy", which the pinned SDK does not retry (it
//    only retries -32003 session_busy). The shim rewrites exactly that shape
//    so the SDK's bounded busy wait/retry keeps the turn open while
//    autonomous or background work finishes; ambiguous bare end_turn replies
//    are never resent.
//
// The flags token carries the three independent kill switches, so a disabled
// transform is skipped inside the single program:
// BB_KIMI_LIVE_OUTPUT_SHIM=0, BB_KIMI_FS_WRITE_SHIM=0, BB_KIMI_BUSY_SHIM=0
// (tests, recordings). The shim also drains and forwards the agent's stderr —
// an undrained pipe deadlocks the agent once it fills the kernel pipe buffer.
//
// The quota gate checks turn/start against Kimi's usage windows: kimi's
// acp-server answers a quota-exhausted (429) prompt with a bare end_turn and
// no updates, which bb renders as an inexplicable empty turn. While a window
// is fully spent the gate fails the turn fast with a typed rateLimited
// recovery hint instead. BB_KIMI_QUOTA_GATE=0 disables it (tests, recordings).
//
// Worktree roots (#19): bb hosts before 0.52.0 send a managed worktree's Git
// metadata only as additionalWorkspaceWriteRoots, including plain files such as
// .git/packed-refs, which the SDK forwards as ACP additionalDirectories and
// Kimi rejects. The innermost router fills additionalDirectories with the
// existing directories among those roots when the host omits it (bb >= 0.52.0
// sends it, get-bb/bb#8612); write roots stay intact.
//
// `withKimiInstallation` sits just inside the plan-mode mapper and outside the
// wire shim: it answers provider/installation/status|run itself and passes every
// other request through; the shim only rewrites session-launch requests, so the
// two never touch the same lines.
//
// K3.2 Flash for API-key logins: Kimi only writes that model into config.toml
// after an OAuth login. `withKimiModelConfig` sits just outside the wire shim
// and, before model/list and session launches reach the SDK, appends the
// missing model table to the Kimi config.toml (additive, idempotent, skipped
// when the model is already defined). BB_KIMI_MODEL_CONFIG=0 disables it.
//
// The outermost filter drops Kimi's replaceable agent title when it comes
// from BB's harness-instruction prefix. BB then keeps its generated title or
// user-prompt fallback; genuine Kimi-generated titles pass through unchanged.
export const experimental_providerBridge = suppressHarnessAgentTitlesOnBridge(
  gateQuotaExhaustedTurns(
    mapPlanPromptMode(
      withKimiInstallation(
        withKimiModelConfig(
          routeKimiLaunchesThroughWireShim(keepOnlyExistingAdditionalDirectories(acpProviderBridge), {
            busy: process.env.BB_KIMI_BUSY_SHIM !== "0",
            fsWrite: process.env.BB_KIMI_FS_WRITE_SHIM !== "0",
            liveOutput: process.env.BB_KIMI_LIVE_OUTPUT_SHIM !== "0",
          }),
        ),
      ),
    ),
    { enabled: process.env.BB_KIMI_QUOTA_GATE !== "0" },
  ),
);
