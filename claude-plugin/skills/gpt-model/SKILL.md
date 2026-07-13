---
name: gpt-model
description: Change the gptCode upstream GPT model for this session
argument-hint: <model|default>
disable-model-invocation: true
allowed-tools: Bash(node *)
---

Run this command exactly once (use `default` when the argument is empty):

```sh
node "${CLAUDE_PLUGIN_ROOT}/scripts/control.mjs" model "$ARGUMENTS"
```

Return the command output without additional explanation.
