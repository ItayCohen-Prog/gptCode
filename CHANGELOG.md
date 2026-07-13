# Changelog

All notable changes to this project are documented here. The format follows Keep a Changelog and releases use Semantic Versioning.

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
