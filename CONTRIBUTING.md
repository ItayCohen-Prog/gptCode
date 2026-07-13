# Contributing

## Development setup

Requirements: Node.js 20 or newer. Live smoke tests additionally require current Claude Code and Codex CLIs plus `codex login` with ChatGPT.

```powershell
npm test
npm run verify:package
node bin/gptcode.js doctor
```

Tests must not use a real API key or make live model requests. Keep the default suite offline with mock upstreams. Live tests must be explicit, bounded, tool-disabled where possible, and use the isolated gptCode Claude home.

## Pull requests

- Add regression tests for translation, streaming, lifecycle, or isolation changes.
- Do not silently drop an unsupported Anthropic request block; translate it faithfully or return a clear error.
- Preserve the hard Claude-profile boundary and the documented Codex-owned OAuth-cache boundary.
- Update the compatibility matrix and changelog when behavior changes.
- Run `npm run check` before opening the pull request.
