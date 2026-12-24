<p align="center">
  <img src="assets/banner.svg" alt="bb-kimi-code — Run Kimi Code inside bb" width="100%"/>
</p>

<h1 align="center">bb-kimi-code</h1>

<p align="center">
  Run <a href="https://github.com/MoonshotAI/kimi-code">Kimi Code CLI</a> inside
  <a href="https://github.com/get-bb/bb">bb</a> — on your machine and on remote hosts.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"/></a>
  <img alt="bb plugin" src="https://img.shields.io/badge/bb-plugin-7cc7ff"/>
  <img alt="provider bridge: ACP" src="https://img.shields.io/badge/provider%20bridge-ACP-b79cff"/>
  <img alt="conformance: 17/17" src="https://img.shields.io/badge/bridge%20conformance-17%2F17-brightgreen"/>
</p>

---

**bb-kimi-code** is a bb provider plugin: it registers Kimi Code as an agent
provider in bb's provider picker and runs its threads through Kimi Code's ACP
server (`kimi acp`). Because bb delivers the bridge to every enrolled host as
a content-addressed artifact, the same plugin drives Kimi Code on **remote
machines** — the only requirement on a host is an installed and signed-in
`kimi` CLI.

## Features

Everything Kimi Code exposes over ACP works in bb:

- **Threads with streaming, resume, and running/tip fork** — the canonical
  bridge conformance suite passes live against a real `kimi acp`, including both
  fork rules. Historical checkpoint fork is not available because Kimi ACP does
  not expose turn selection.
- **Tool calls on the timeline** — file edits, commands, searches and reads
  render as native bb rows (live-verified with a real file-writing turn).
- **Model picker** — the models Kimi Code reports (`kimi-code/k3`,
  `kimi-code/k3-256k`, `kimi-code/k3.1-pro`, `kimi-code/k3.1-pro-highspeed`,
  K2.8 Preview, K2.7 Code Highspeed, and more — as of CLI 2.4.1).
  Kimi Code CLI adds newer managed models such as `kimi-code/k3.2-flash`
  (K3.2 Flash) to `config.toml` only after an OAuth login; an API-key login
  leaves them out. Before bb lists models or starts a session, the plugin
  appends the missing `kimi-code/k3.2-flash` table to the Kimi `config.toml`
  (`KIMI_CODE_HOME`, default `~/.kimi-code`). The edit only adds text, runs
  once (it is skipped when the model is already defined), keeps the file
  mode, and only applies to configs that use the `managed:kimi-code`
  provider. Set `BB_KIMI_MODEL_CONFIG=0` to turn it off. The model definition
  lives in `KIMI_K32_FLASH_MODEL` in `src/kimi-model-config.ts`.
- **Thinking levels** — Low / High / Max map onto Kimi Code's `thinking`
  session option.
- **Modes and `/plan`** — Default / Plan / Auto / YOLO in the composer footer,
  straight from Kimi Code's `mode` session option; bb's `/plan` composer action
  enters Kimi Code's read-only plan mode before the turn.
- **Slash commands** — `/compact`, `/status`, `/usage`, your skill commands:
  published into bb's composer menu from the live session.
- **Approvals** — gated by bb permission modes (`accept-edits`, `full`);
  Kimi Code's AskUserQuestion arrives as an approval with options.
- **Subagents and swarms** — `Agent` calls appear as delegation rows;
  `AgentSwarm` appears as a workflow with one entry per swarm item. Background
  (`run_in_background`) launches keep their background semantics: launch
  labels, and a thread-scoped completion when the detached result arrives.
- **Background and autonomous turns** — engine-started turns (background-task
  notifications, Stop-hook continuations, scheduled cron jobs) stream into bb
  as ordinary turns instead of running invisibly (requires Kimi Code 2.9.0).
- **Busy handling** — a prompt sent while Kimi is mid-turn is retried within
  the same bb turn instead of dying instantly; a persistent busy ends as a
  visible provider error with Kimi's real reason, never an empty success.
- **Live command output** — a running command's output streams into bb while
  the command runs, without duplicating the final result (requires 2.9.0).
- **Failed turns and retry progress** — a turn that fails after retries ends
  as a typed provider error carrying Kimi's reason, and the engine's
  "retrying (attempt N)" progress stays visible in the turn (requires 2.9.0).
- **Image input** — local images are sent as ACP image blocks.
- **Skills** — `.kimi-code/skills` and `.agents/skills` are discovered for
  user and project roots.
- **Maintenance** — sign-in detection (`kimi login` hints), account usage
  windows (5h / weekly / monthly / booster) from Kimi's usage endpoint in
  bb's **Provider usage** panel, and installing or updating Kimi Code from
  bb on a host.
- **Quota guard** — when a usage window is fully spent, new turns fail fast
  with a rate-limit error naming the window and its reset time instead of
  Kimi's silent empty turn (`BB_KIMI_QUOTA_GATE=0` disables the guard).

Known limits (protocol- or product-level, not plugin bugs): no video input
(ACP has no video content block), and MCP servers are configured by Kimi Code
itself.

## Compatibility

Verified support boundaries for this release (0.2.22):

| Component | Version | Notes |
| --- | --- | --- |
| bb | >= 0.46 | desktop app or `npx bb-app@latest` |
| `@get-bb/plugin-sdk` | 0.6.271 (pinned) | the ACP bridge kit the plugin builds against |
| Kimi Code CLI | **2.9.0 required** for the reliability behaviors | autonomous-turn streaming (#5447/#5586), typed failed turns (#5357), retry progress (#5417), live command output (#5525) |

On Kimi Code 2.7.3 and earlier the plugin still works, but the behaviors that
depend on those upstream fixes are absent: engine-started turns stay hidden,
prompts sent during them get a premature empty success with the prompt
silently queued, model-request retries are silent, command output appears
only after the command ends, and failed model requests end as empty
`end_turn` turns. The plugin's quota guard (typed rate-limit error with the
reset time) works on all supported versions.

The plugin adds its own wire normalization on top of the pinned SDK (no SDK
upgrade needed), applied by one self-contained `node -e` normalizer process
per session: `turn.agent_busy` → `session_busy` translation, turn-less
`fs/write_text_file` visibility, and live-output status normalization. Each
transform has a `BB_KIMI_*=0` kill switch (see the bundled `kimi-code`
skill).

## Requirements

- [bb](https://github.com/get-bb/bb) >= 0.46 (desktop app or `npx bb-app@latest`)
- [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code) **2.9.0** on every
  host you want the verified reliability behaviors on (see Compatibility) —
  or let bb install it for you from the provider card
- Sign in on each host: `kimi login`

## Install

From the marketplace:

```
bb marketplace add git:github.com/dpolishuk/bb-kimi-code@main
```

then install **Kimi Code** from the `kimi-code` catalog in
Settings → Plugins → Marketplace. Details and release flow:
[docs/marketplace.md](docs/marketplace.md).

Or directly:

```
git clone https://github.com/dpolishuk/bb-kimi-code.git
bb plugin install ./bb-kimi-code
```

Then pick **Kimi Code** in bb's provider picker and start a thread.

## How it works

The plugin is deliberately thin. The server entry registers the provider
declaration; the host entry re-exports bb's published ACP bridge
(`@get-bb/plugin-sdk/provider-bridge/acp-next`) and registers a small `kimi`
dialect carrying maintenance facts (install script, sign-in detection). bb
builds the host artifact, ships it to the target host's daemon
content-addressed, and the bridge drives `kimi acp` over stdio — locally or
remotely, through the same code path.

```
bb server --> host daemon (any enrolled machine) --> kimi acp --> Kimi models
```

## Documentation

- [Architecture overview](docs/architecture.md) — components, request flow,
  remote hosts, trust model, testing layers.
- [Setup guide](docs/setup.md) — step by step: install bb, Kimi Code, the
  plugin; first thread; remote hosts; troubleshooting.

## Development

```
npm install
npm test            # unit + contract tests
npm run typecheck
npm run build       # bb plugin build
```

Live integration tests run against a real, signed-in `kimi` CLI and are
gated off by default (the conformance suite spends a few model tokens):

```
BB_KIMI_LIVE=1 npx vitest run kimi-live.conformance.test.ts \
  kimi-live.session-state.test.ts kimi-live.maintenance.test.ts \
  kimi-live.tools.test.ts
```

The repo carries an engineering knowledge base in [OKF v0.2](knowledge/index.md)
(`knowledge/`) — architecture, contracts, and the decisions behind them.

## License

[MIT](LICENSE) (c) Dmitry Polishuk
