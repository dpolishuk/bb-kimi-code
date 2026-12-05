---
name: kimi-code
description: Operating constraints of the Kimi Code agent provider in bb — install, sign-in, models, thinking levels, and permission modes on local and enrolled hosts.
---

# Kimi Code provider

Threads on the `kimi-code` provider run the locally installed Kimi Code CLI
through its ACP server (`kimi acp`). On enrolled hosts the CLI must be
installed on that host.

## Requirements

- Kimi Code CLI on the machine: <https://github.com/MoonshotAI/kimi-code>
  (`curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`).
- Sign-in on the same machine: `kimi login` (device-code flow). A thread that
  fails auth surfaces bb's typed `authRequired` state; sign in on the host and
  retry.

## Per-session options

The model picker lists the models kimi reports for the session
(`kimi-code/k3`, `kimi-code/k3-256k`, `kimi-code/kimi-for-coding`,
`kimi-code/kimi-for-coding-highspeed` as of CLI 2.2.0). The reasoning-level
picker maps onto kimi's thinking levels: Low / High / Max.

## Modes and commands

- kimi's slash commands (`/compact`, `/status`, `/usage`, skill commands)
  appear in the composer's `/` menu from the live session.
- kimi's mode selector (Default / Plan / Auto / YOLO) is published as the
  session's `mode` option and sits in the composer footer; pick Plan there or
  use bb's `/plan` composer action for read-only planning.
- bb's own permission modes still gate approvals on top: `accept-edits`
  auto-approves workspace file edits, `full` approves everything. bb's
  `auto` mode is not offered — the ACP bridge cannot enforce it.

## Limits

- Video input is not available through ACP (the handshake advertises image
  only); audio is not supported by kimi itself.
- Running/tip fork is supported through the SDK live-source handoff: fork and
  close on the source ACP connection, then resume the target in its own process.
  The session lock stays enabled. Historical checkpoint fork is unavailable
  because Kimi ACP does not expose turn selection.
- Thread archive and rename are not mirrored into kimi sessions.
- MCP servers come from kimi's own configuration (`/mcp-config`, config.toml),
  not from bb.

## Quota exhaustion

When the account's usage window is fully spent (the weekly 7-day window most
often), kimi's ACP server answers prompts with a bare `end_turn` and no
updates — the 429 never reaches the wire, so without the guard the thread
shows "The agent ended the turn without replying" and nothing else. The
plugin guards this: while a window is 100% used, a new turn fails immediately
with a typed rate-limit error naming the spent window and its reset time
(check the usage windows on the provider card). The guard reads the same
usage endpoint as the maintenance panel, fails open when the endpoint is
unreachable or stale, and `BB_KIMI_QUOTA_GATE=0` turns it off.

## File writes

Kimi delegates file writes to bb over ACP `fs/write_text_file`. An in-turn
edit shows as one native file change (the write merges into the edit tool
call). A write with no open turn — a background subagent's edit — is wrapped
by the plugin's wire shim (one `node -e` normalizer process per session) in a
synthesized edit tool call carrying the real path, so bb opens a bounded turn
and shows the change with its real diff instead of dropping it to an
unhandled provider event; a failed write shows as a failed file change.
`BB_KIMI_FS_WRITE_SHIM=0` turns the fs-write transform off.

## Background and autonomous turns (Kimi 2.9.0)

Verified against CLI 2.9.0 (2.7.3 hides these turns and returns premature
empty successes):

- **Background Agent launches keep background semantics.** `run_in_background:
  true` launches surface as delegation rows with `Launching subagent` /
  `Launched subagent` labels and complete on thread scope when the detached
  result arrives. (2.9.0 titles the launch update "Launching background
  <type> agent: …"; the plugin's dialect recognizes both that and the
  foreground "Launching <type> agent: …" form.)
- **Engine-started turns stream as ordinary bb turns.** Background-task
  completion notifications, blocking Stop-hook continuations, and scheduled
  cron jobs each arrive as exactly one bounded native bb turn (long thinking
  pauses can split one engine turn into a few bounded bb turns at the quiet
  window — no content is duplicated).
- **File writes from background agents stay visible.** A subagent write that
  arrives with no open turn is wrapped by the wire shim's fs-write transform
  into a bounded turn with a native fileChange (real diff) instead of an
  unhandled provider event.

## Busy prompts

A prompt sent while Kimi is mid-turn (including during an autonomous turn) is
not lost and not answered with an empty success:

- During a regular or notification turn the engine rejects the concurrent
  prompt (`-32600` / `turn.agent_busy`); the plugin's wire shim translates
  that exact shape to the `session_busy` form the pinned SDK retries, so the
  prompt is delivered once the running turn finishes — answered exactly once,
  in the same bb turn. A persistent busy ends as a visible provider error
  with Kimi's real reason. `BB_KIMI_BUSY_SHIM=0` turns the busy transform off.
- **Cron turns follow the same contract.** A prompt sent *during a scheduled
  cron turn* is rejected `-32600` / `turn.agent_busy` exactly like any other
  busy prompt (verified on persisted bb events of `thr_h4pa94xrv5`, Kimi
  2.9.0). Under a frequent recurring cron (`* * * * *`) the bounded retry
  finds no quiet window, so the turn ends as a visible provider error with
  Kimi's real reason within seconds — never a silent hang, never an empty
  success. The failed status lands on the open bb turn the steer folded into;
  steer between cron turns and resend if a steer lands inside one.

## Turn progress and failures (Kimi 2.9.0)

Verified against CLI 2.9.0 (2.7.3 lacks all three behaviors):

- **Failed turns are typed errors.** A model request that fails after the
  turn started rejects the prompt with a JSON-RPC error (`-32603`,
  `data.code` like `provider.api_error`), so bb fails the turn with a visible
  provider error carrying Kimi's real reason — not an empty successful turn
  with "The agent ended the turn without replying".
- **Retry progress stays visible.** While the engine retries a failed model
  request, the turn streams "Model request failed; retrying (attempt N) ·
  <delay> · <status> · <message>" as assistant-visible text before the
  recovered answer (bb does not advertise ACP session notices, so Kimi uses
  the message fallback).
- **Long commands stream output live.** With no editor terminal (bb's case),
  a running command's cumulative output reaches bb while the command runs,
  and the final result is not duplicated. The plugin's wire shim adds the
  `in_progress` status the pinned SDK requires to Kimi's status-less
  snapshots; `BB_KIMI_LIVE_OUTPUT_SHIM=0` turns the live-output transform off.

These need CLI 2.9.0 on the host; older CLIs keep the previous behavior
(silent retries, output only after the command ends, empty successful turns
on failure).
