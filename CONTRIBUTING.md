# Contributing

## Development setup

Requirements: Node.js 20 or newer. Live smoke tests additionally require current Claude Code and Codex CLIs plus `codex login` with ChatGPT.

```powershell
npm test
npm run verify:package
node bin/gptcode.js doctor
```

Tests must not use a real API key or make live model requests. Keep the default suite offline with mock upstreams. Live tests must be explicit, bounded, tool-disabled where possible, and use the isolated gptCode Claude home.

## Native-first architecture

Treat Claude Code as the harness and gptCode as a provider-protocol adapter. Before adding behavior, look for a documented Claude Code setting, request field, response field, tool, or workflow mechanism that already owns it. Prefer configuring or translating that native contract over creating a parallel gptCode subsystem.

Do not add a custom compactor, transcript rewriter, scheduler, agent runner, permissions system, skill loader, model picker, or retry loop. A provider-boundary shim is acceptable only when Codex cannot consume a standard Anthropic field directly; it must preserve the field's semantics, avoid mutating Claude's saved state, and include regression coverage. If the semantics cannot be preserved, return a clear compatibility error.

The default system preamble may identify GPT's adapter role, but it must not prescribe tool selection, skill routing, agent or Workflow structure, retries, review gates, or completion policy. Those decisions belong to Claude Code and the user's task instructions.

## Pull requests

- Add regression tests for translation, streaming, lifecycle, or isolation changes.
- Do not silently drop an unsupported Anthropic request block; translate it faithfully or return a clear error.
- Prefer Claude Code's documented settings and tools over gptCode-specific controls.
- Preserve the hard Claude-profile boundary and the documented Codex-owned OAuth-cache boundary.
- Update the compatibility matrix and changelog when behavior changes.
- Run `npm run check` before opening the pull request.
