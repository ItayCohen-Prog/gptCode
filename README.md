# gptCode

Run the Claude Code terminal experience with GPT models and your existing Codex ChatGPT login.

gptCode starts the stock `claude` executable with a session-local Anthropic-compatible proxy. Claude Code keeps handling the terminal UI, permissions, tools, project instructions, skills, hooks, MCP, sessions, and subagents. The proxy translates Anthropic Messages requests into OpenAI Responses requests authenticated through Codex OAuth.

> [!IMPORTANT]
> gptCode is an independent compatibility project. It is not affiliated with or supported by Anthropic or OpenAI. The Codex subscription backend can change; pin tested CLI versions and run `gptcode doctor` after upgrading either CLI.

## Why this exists

Claude Code and Codex have different strengths. gptCode combines Claude Code's mature terminal harness with GPT reasoning models without modifying either installed CLI.

```text
claude (isolated gptCode profile)
        │ Anthropic Messages API
        ▼
127.0.0.1:<random port>  gptCode proxy
        │ OpenAI Responses API
        ▼
ChatGPT Codex backend  ◄── short-lived access token owned by Codex CLI
```

## Requirements

- Node.js 20 or newer.
- Claude Code CLI 2.1.203 or newer installed and available as `claude` (required for the native model/effort menus used by gptCode).
- Codex CLI installed and available as `codex`.
- A ChatGPT login in Codex: run `codex login`, then confirm with `codex login status`.
- Codex file-based credential storage. If you explicitly changed `cli_auth_credentials_store` to `keyring`, gptCode cannot read the resulting short-lived access token.

The current release is live-tested on Windows 11 with Node 22.17.0, Claude Code 2.1.207, and Codex CLI 0.144.1. The offline suite targets Windows, macOS, and Linux on Node 20 and 22.

## Install

From an existing checkout:

```powershell
npm install -g .
gptcode doctor
```

After the package is published to npm:

```powershell
npm install -g gptcode
gptcode doctor
```

Then start it from any project:

```powershell
gptcode
```

The npm `bin` entry creates the appropriate `gptcode`, `gptcode.cmd`, and `gptcode.ps1` shims. The repository wrappers are also available for checkout-based development.

## Everyday use

```powershell
gptcode                                      # interactive session
gptcode -p "Explain this repository"        # Claude Code print mode
gptcode --effort xhigh                       # native Claude effort control
gptcode --model sonnet                       # balanced family mapping
gptcode --gpt-model gpt-5.6-terra            # direct GPT starting selection
gptcode --clean                              # ignore project/local settings
gptcode doctor                               # prerequisites and auth check
```

Most unrecognized options pass through to Claude Code. This includes permission modes, tool controls, MCP configuration, output formats, session resume, foreground worktrees/agents, and structured output. Detached `--bg`, `--background`, and `--tmux` modes are rejected because their worker process would outlive the session-local proxy. Claude installation commands (`update`, `upgrade`, `install`) are also blocked so gptCode cannot modify the shared normal-Claude executable. gptCode consumes `--model`, `--gpt-model`, `--clean`, `--no-gptcode-plugin`, and `--settings`; family model names are normalized to their real GPT IDs, and user settings are merged into a temporary file inside the isolated gptCode profile.

### Model and effort controls

Claude Code starts on the real GPT model ID and labels it truthfully (for example, `gpt-5.6-sol`). Its built-in `/model` picker exposes the two GPT targets using a custom row for the selected model and a dynamically renamed, GPT-backed row for the other:

| Picker label | GPT target |
| --- | --- |
| GPT-5.6 Sol via gptCode | `gpt-5.6-sol` |
| GPT-5.6 Terra via gptCode | `gpt-5.6-terra` |

Use Claude's native `/model`, `/effort`, `--model`, and `--effort` controls for normal work. The built-in effort slider exposes auto, low, medium, high, xhigh, max, and Ultracode; Ultracode uses GPT xhigh reasoning with Claude Code's workflow preset. Some explanatory copy inside Claude's native menu still names Claude families because that text is built into the shell; the gptCode footer and status command are the canonical routing display.

Press `Enter` in `/model` to save the choice inside gptCode's isolated Claude profile, or `s` for the current session only. The saved choice is honored on the next `gptcode` launch and never changes normal Claude Code's settings. `fable` is an internal compatibility row used to render the alternate GPT option; do not pass it on the command line.

The bundled session-only plugin adds one backend verification command. It reports both the latest main turn and latest built-in workflow/Agent worker without allowing the worker to replace the main footer:

```text
/gptcode:gpt-status
```

Because Claude Code implements custom slash commands as model-invoked skills, this diagnostic uses a normal GPT tool turn to read the local proxy. For zero-token, always-on confirmation, use the gptCode footer instead.

The plugin is loaded with `--plugin-dir` only inside gptCode. It is never installed into normal Claude Code. Use `--no-gptcode-plugin` to disable it for a run.

## OAuth only—no API key

gptCode does not use `OPENAI_API_KEY`, does not fall back to API billing, and strips ambient OpenAI and Anthropic provider variables from the Claude child process.

The authentication flow is deliberately narrow:

1. gptCode reads the short-lived access token already cached by Codex.
2. If that token is close to expiry or the backend returns 401, gptCode starts the installed `codex app-server` and requests `account/read` with `refreshToken: true`.
3. Codex performs its normal managed OAuth refresh.
4. gptCode rereads only the resulting access token.

gptCode never uses, copies, exposes, or writes the Codex refresh token and never rewrites `~/.codex/auth.json`. It parses Codex's credential document only to extract the short-lived access token. Codex remains the sole owner of its login cache. The cache is shared by default, so the Codex process may update it during a normal OAuth refresh.

For a completely separate Codex login cache, set `GPTCODE_CODEX_HOME` to a dedicated directory and run Codex login against that directory once:

```powershell
$env:GPTCODE_CODEX_HOME = "$HOME\.gptcode\codex"
$env:CODEX_HOME = $env:GPTCODE_CODEX_HOME
codex login
Remove-Item Env:CODEX_HOME
gptcode
```

Persist `GPTCODE_CODEX_HOME` in your shell profile if you choose this stricter mode. Do not copy `auth.json` between homes; log in normally so each profile owns its refresh-token lifecycle.

When `GPTCODE_CODEX_HOME` is set, gptCode ignores any ambient `CODEX_ACCESS_TOKEN` and removes it from the Codex refresh child. The dedicated auth file is therefore a hard credential boundary, not merely a path preference.

## Isolation from normal Claude Code and Codex

Claude isolation is a release invariant, not a convention. Codex OAuth ownership is kept separate, while its normal login cache is shared by default so the existing login works without a second sign-in:

| Surface | Normal CLI | gptCode |
| --- | --- | --- |
| Claude user state | `~/.claude` | `~/.gptcode/claude` via `CLAUDE_CONFIG_DIR` |
| Native picker alias state | none | `~/.gptcode/picker-state.json`, used only to restore the stable GPT target Claude saved as `fable` |
| Claude session history | normal Claude profile | isolated gptCode profile |
| Claude plugins/skills/hooks | normal Claude profile | isolated profile plus bundled session plugin |
| Provider environment | caller's normal environment | protected loopback routing; provider credentials and proxy variables stripped from child |
| Local proxy | none | `127.0.0.1` random port and random per-launch token |
| Codex refresh token | owned by Codex | never accessed, used, exposed, or written by gptCode |
| Codex access token | owned/cached by Codex | read by the proxy only; stripped from Claude and its tools |

Project-owned files such as `CLAUDE.md`, `.claude/settings.json`, project skills, and `.mcp.json` still load by default because they are part of the project being worked on. `gptcode --clean` limits Claude setting sources to the isolated user profile when troubleshooting.

Running gptCode does not set persistent environment variables, modify PATH, install a Claude plugin, or write to normal Claude user settings. The proxy may ask Codex itself to refresh the shared login cache when required; use `GPTCODE_CODEX_HOME` if even that normal Codex-owned update must be separated. Uninstalling the npm package does not remove `~/.gptcode`; delete that directory separately only if you also want to delete gptCode session history and settings.

## Configuration

Create a per-user starter file:

```powershell
gptcode config init
gptcode config path
```

The default path is `~/.gptcode/config.json`. Set `GPTCODE_CONFIG` to use another file or copy [`gptcode.config.example.json`](./gptcode.config.example.json).

Important fields:

- `models.default`: fallback GPT model and effort.
- `models.families`: Opus/Sonnet/Haiku/Fable mappings.
- `reasoning.summary`: reasoning summary mode; set `null` to disable.
- `reasoning.mode`: optional backend reasoning mode.
- `reasoning.budgetTiers`: legacy extended-thinking budget mapping.
- `text.verbosity`: optional Responses verbosity.
- `subagent`: Claude Code Agent/Workflow routing policy. The default `force: false` preserves native inheritance and explicit per-agent choices. Set `force: true` only when you intentionally want every worker pinned to the configured model/effort.
- `systemPreamble`: short identity/adapter preamble; set `null` or an empty string to disable.
- `launcher.statusLine`: enable the backend-aware gptCode footer.
- `models.picker`: exactly two distinct GPT display names and upstream targets used by the native `/model` menu. Its effort values are validated fallbacks for direct model-ID requests; the native `/effort` selection wins during interactive use.
- `launcher.enableToolSearch`: preserve Claude MCP tool search when using a third-party base URL.
- `launcher.env`: additional child-only environment values. Provider routing and credential variables are reserved and cannot be overridden here.

Supported environment variables:

| Variable | Purpose |
| --- | --- |
| `GPTCODE_HOME` | Override the gptCode state root |
| `GPTCODE_CONFIG` | Override the JSON configuration path |
| `GPTCODE_CODEX_HOME` | Use a separate Codex OAuth profile |
| `GPTCODE_CLAUDE_BIN` | Override the Claude executable |
| `GPTCODE_CODEX_BIN` | Override the Codex executable |
| `GPTCODE_LOG=debug` | Show proxy diagnostics |
| `GPTCODE_DUMP=<dir>` | Write translated requests for debugging; sensitive |

## Translation coverage

| Capability | Status |
| --- | --- |
| Text and streaming deltas | Tested |
| Claude client tools and parallel function calls | Tested, including interleaving |
| Tool-result text and images | Tested translator path |
| Image and base64 PDF input | Implemented |
| Extended reasoning replay across tool turns | Tested with encrypted reasoning items |
| Native Claude effort slider | Live-tested |
| Structured output / `--json-schema` | Mapped, unit-tested, and live-tested |
| Strict function schemas | Mapped and unit-tested |
| Built-in Agent and Workflow routing | Live-tested with genuine Claude Agent/Workflow fan-out; defaults to native model/effort inheritance |
| MCP/tool search | Enabled; requires broader live regression coverage |
| Project skills, hooks, commands, and agents | Handled by Claude Code in the isolated profile |
| Anthropic server-hosted tools | Explicitly rejected; they are not silently dropped |
| Token counting | Conservative approximation, not model-exact |

### Deliberate compatibility behavior

- Sampling fields that GPT reasoning models reject (`temperature`, `top_p`, `top_k`) are removed.
- Unsupported input blocks fail with a clear 400 instead of silently changing the prompt.
- Malformed function-call arguments fail translation instead of becoming `{}`.
- Codex's subscription backend is stream-only; gptCode aggregates streams when Claude requested JSON.
- The backend currently rejects `max_output_tokens`, so gptCode cannot enforce Claude's requested output cap upstream.
- Claude's `--output-format json` cost fields are calculated from the virtual Claude family and are not authoritative for ChatGPT-plan usage. Use `/gptcode:gpt-status` for the backend-confirmed model/effort; use Codex/ChatGPT account surfaces for quota information.
- Detached/background Agent View modes are intentionally rejected until gptCode has a durable isolated proxy broker. The launcher blocks detached flags and interactive `agents`, and disables the in-session Agent View affordance; foreground built-in Agent and Workflow tools remain supported.

## CLI reference

```text
gptcode [claude options]       Launch Claude Code through gptCode
gptcode doctor                Check Node, Claude, Codex, OAuth, config, isolation
gptcode auth status           Show safe OAuth readiness metadata
gptcode config path           Print the active config path
gptcode config init           Create a starter config without overwriting
gptcode serve --port 4141     Run only the local proxy
gptcode --help                Show help
gptcode --version             Show package version
```

`gptcode serve` prints a newly generated local bearer token. Treat that terminal output as sensitive. Normal `gptcode` sessions keep the token internal. `doctor` and `auth status` perform a bounded, non-generation request to verify that the Codex backend accepts the cached OAuth access token.

## Troubleshooting

Start with:

```powershell
gptcode doctor
```

### Codex OAuth is not available

```powershell
codex login
codex login status
gptcode auth status
```

If Codex stores credentials in the OS keyring, switch Codex to file storage or use a dedicated `GPTCODE_CODEX_HOME` configured for file storage. gptCode will not ask for an API key.

### Claude starts normally instead of showing gptCode

Confirm the command path:

```powershell
Get-Command gptcode
gptcode --version
```

Reinstall from the checkout with `npm install -g .` if the shim points to an older package.

### A model disappeared or stopped working

The GPT model IDs available to ChatGPT/Codex accounts can change. Run a direct smoke test, update your per-user model mapping, and check the current Codex release before assuming the translator is broken.

### Inspect a failed translation

```powershell
$env:GPTCODE_LOG = "debug"
gptcode -p "small reproduction"
Remove-Item Env:GPTCODE_LOG
```

Use `GPTCODE_DUMP` only in a private directory and remove dumps after debugging; they may include prompts, file content, and tool results.

## Development

The runtime has no npm dependencies.

```powershell
npm test
npm run verify:package
npm run check
```

The offline suite covers OAuth selection and non-mutation, dedicated-profile boundaries, request/response translation, streaming, CRLF framing, parallel calls, structured output, refusals, config merging, proxy authentication, model/effort control, launcher isolation, native subagent inheritance/observability, unsafe detached-mode rejection, and package contents.

Validate the bundled Claude plugin with an installed Claude CLI:

```powershell
$env:CLAUDE_CONFIG_DIR = "$env:TEMP\gptcode-plugin-validation"
claude plugin validate .\claude-plugin
```

See [CONTRIBUTING.md](./CONTRIBUTING.md), [SECURITY.md](./SECURITY.md), and [CHANGELOG.md](./CHANGELOG.md).

## Release checklist

- `npm run check` passes on Node 20 and 22 across Windows, macOS, and Linux.
- `claude plugin validate ./claude-plugin` passes on the minimum supported Claude version.
- A packed-tarball install exposes `gptcode --help` and `gptcode doctor`.
- A live OAuth smoke test confirms the backend model and effort.
- Normal `~/.claude` and Codex auth bytes are unchanged when no refresh is required.
- Interrupting Claude terminates the owned proxy.
- README compatibility claims match explicit tests.
- No secrets, debug dumps, tests, or development scripts appear in the tarball.
- The public GitHub release is tagged `v<package version>` and npm trusted publishing is configured for `.github/workflows/publish.yml`.

## License

[MIT](./LICENSE)
