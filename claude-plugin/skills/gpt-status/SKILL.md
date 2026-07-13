---
name: gpt-status
description: Show backend-observed gptCode model, reasoning effort, latest main turn, and latest built-in workflow subagent
disable-model-invocation: true
allowed-tools: Bash(node *)
---

Run this command exactly once:

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/control.mjs" status
```

Return the command output without additional explanation.
