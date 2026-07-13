---
name: gpt-effort
description: Change the gptCode upstream reasoning effort for this session
argument-hint: <auto|light|medium|high|extra-high|ultra>
disable-model-invocation: true
allowed-tools: Bash(node *)
---

Run this command exactly once (use `auto` when the argument is empty):

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/control.mjs" effort "$ARGUMENTS"
```

Return the command output without additional explanation.
