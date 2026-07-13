---
name: gpt-status
description: Show the active gptCode model, reasoning effort, and backend-confirmed latest turn
disable-model-invocation: true
allowed-tools: Bash(node *)
---

Run this command exactly once:

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/control.mjs" status
```

Return the command output without additional explanation.
