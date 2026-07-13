---
name: gpt-status
description: Show the initial or latest backend-observed gptCode model, reasoning effort, and latest main turn
disable-model-invocation: true
allowed-tools: Bash(node *)
---

Run this command exactly once:

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/control.mjs" status
```

Return the command output without additional explanation.
