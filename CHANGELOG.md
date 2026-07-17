# Changelog

All notable changes to this project are documented here. The format follows Keep a Changelog and releases use Semantic Versioning.

## [Unreleased]

### Fixed

- Removed adapter-specific Workflow retry and evidence-gate instructions from the default system preamble. Claude Code once again owns native Workflow orchestration, retry behavior, review policy, and completion decisions without gptCode steering them.
- Added an inert `GPTCODE_ACTIVE=1` child-process marker so downstream launchers can prevent gptCode provider settings from leaking into normal Claude Code sessions.

## [1.1.1] - 2026-07-16

### Fixed

- Claude Code's native `context_management` tool-result and thinking-block edits now reach GPT requests instead of being discarded. Counting and generation use the same edited view, Anthropic-compatible edit statistics are returned, and saved transcripts remain untouched.
- GPT context-window failures now return Claude's native `invalid_request_error` / `Prompt is too long` semantics in both JSON and streaming paths so Claude Code can run its normal compaction recovery.
- The bundled `claude-api` skill now uses Claude Code's native `skillOverrides` setting to remain manually invocable without being auto-loaded by unrelated Workflows or subagents. The prior custom payload rewrite and skill-routing prompt were removed.
- Token counting accounts conservatively for code/JSON/Markdown density instead of assuming every input averages four characters per token.

### Changed

- Documented the native-first architecture rule: Claude Code owns UX, tools, skills, agents, Workflows, retries, and compaction; gptCode only translates provider semantics or fails clearly when faithful translation is impossible.

## [1.1.0] - 2026-07-13

### Added

- Account-aware native `/model` discovery for every visible GPT model in the current Codex OAuth catalog, including GPT-5.6 Luna and older/specialized GPT choices when available.
- Model-specific supported-effort metadata, effective-effort status reporting, and startup reconciliation for default, family, and forced-worker routes.

### Changed

- Native `/model`, `/effort`, and `/status` plus the gptCode footer are the single interactive UX; the former two-row/Fable presentation is retained only as a legacy settings migration.
- Unsupported effort choices are clamped to the closest model-supported level instead of failing later at the backend.
- Backend requests use the public identity reported by the installed Codex app-server for subscription-model compatibility and also identify gptCode with `x-gptcode-version`.
- The isolated Claude child explicitly disables telemetry, error reporting, Agent View, and its auto-updater while retaining the gateway request required for model discovery.

### Fixed

- GPT-5.6 Luna no longer fails because the proxy advertised an unrelated client identity.
- Non-object tool schemas now fail locally with an actionable compatibility error instead of reaching the backend or entering a misleading retry path; object-root Workflow schemas remain supported.
- Resumed sessions tolerate malformed trailing journal lines and reject missing models instead of silently switching targets.
- Unknown gateway IDs fail locally, one-model catalogs return an empty discovery page, and removed family/forced-worker targets are validated before launch.

## [1.0.4] - 2026-07-13

### Changed

- Claude's built-in `/status` screen is now the canonical zero-token session/model/connection view, paired with the always-visible gptCode model/effort/OAuth footer.
- Removed the redundant `/gptcode:gpt-status` model-invoked skill and stopped loading a session plugin solely for status. The legacy `--no-gptcode-plugin` launcher flag remains an accepted no-op for compatibility.

## [1.0.3] - 2026-07-13

### Changed

- Built-in Claude Code Agent and Workflow workers now inherit the currently selected GPT model and effort by default; fixed worker pinning remains an explicit `subagent.force: true` option.
- `/gptcode:gpt-status` now reports the latest backend-confirmed worker route separately from the latest main turn.
- Detached Agent View/background modes are rejected until a worker-safe persistent proxy is available.

### Fixed

- `subagent.force: false` no longer exports Claude's highest-priority worker-model override.
- Native per-agent effort choices override gptCode's internal family alias suffixes, while internal low-cost probes remain isolated from the main footer.
- `--model haiku`, `sonnet`, and `opus` retain their configured family effort; direct `model@effort` input is normalized truthfully.
- Resumed sessions keep their saved model unless the launch explicitly supplies `--model` or `--gpt-model`, including legacy transcripts that stored Claude compatibility-family IDs.
- Ambient Claude worker/effort/thinking variables can no longer silently override gptCode's native menus.
- A dedicated `GPTCODE_CODEX_HOME` ignores ambient Codex access tokens in both reads and refresh children.
- The packaged test-only upstream override is restricted to loopback hosts.
- Shared Claude installation commands are blocked, subcommand help is no longer swallowed, `--port=...` is accepted, stale runtime settings are scavenged, and proxy startup errors fail immediately.
- Deferred `tool_reference` results produced by built-in Workflow/ToolSearch loops now translate as valid paired tool outputs instead of aborting the workflow.

## [1.0.2] - 2026-07-13

### Added

- GPT-5.6 Sol and Terra choices in Claude Code's built-in `/model` picker.
- Native `/effort` support for low, medium, high, xhigh, max, and Ultracode.

### Changed

- Removed the redundant proxy-only model and effort plugin commands; the built-in menus are now the single source of truth.
- Hidden background-model calls no longer replace the user-turn model/effort shown by the gptCode status line.
- `gptcode doctor` and normal launches now enforce Claude Code 2.1.203 or newer for the required native-menu features.

### Fixed

- Claude internal system-role probes are folded into upstream instructions instead of failing translation.
- Ultracode maps to GPT xhigh reasoning while retaining Claude Code's workflow preset.
- Native model and effort choices can no longer be silently replaced by proxy environment overrides.
- Subagent calls no longer replace the main-turn footer, and the footer follows a newly selected model or effort immediately.
- Model choices saved from `/model` are honored on the next isolated gptCode launch.

## [1.0.1] - 2026-07-13

### Fixed

- Claude Code's startup card and model accounting now use the selected GPT model ID instead of a misleading Claude compatibility name.
- Custom model metadata gives the GPT model a truthful display name and declares its supported effort/thinking controls.

## [1.0.0] - 2026-07-13

### Added

- Isolated `gptcode` launcher with per-user Claude state under `~/.gptcode`.
- Codex OAuth broker that delegates refresh to the installed Codex CLI.
- Anthropic Messages to OpenAI Responses translation for text, images, PDFs, tools, structured output, reasoning replay, streaming, and token-count estimates.
- Session-scoped Claude plugin commands for GPT model, effort, and backend status.
- `doctor`, `auth status`, configuration, proxy-only, and package verification commands.

### Security

- Random per-launch proxy credentials and authenticated readiness/control/audit routes.
- Protected provider environment variables and no API-key fallback.
- Client-disconnect cancellation and bounded request/SSE buffers.
- OAuth bearer and corporate proxy variables are stripped from the Claude child process.

### Fixed

- Unix npm symlink launch, direct GPT model overrides, bare Claude family aliases, and unavailable default model routing.
- Parallel tool-call streaming, CRLF SSE parsing, stream terminal exclusivity, retry cancellation, and downstream backpressure.
