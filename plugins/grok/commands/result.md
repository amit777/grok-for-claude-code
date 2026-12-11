---
description: Show the output of a finished grok job
argument-hint: "<job-id> [--json]"
allowed-tools: Bash(node:*)
---

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" result $ARGUMENTS
```

Job ids are indexed globally, so this works from any directory — including a different worktree than the one that launched the job.

Relay the output. If the job did not succeed, lead with the reason and the hint rather than the raw payload:

- `denied` — a tool call grok needed was refused, because it asked for an approval a headless run cannot give (an approval rule in the user's grok config, say), and grok produced nothing.
- `empty` — it ran cleanly and produced nothing. Usually the prompt, not a fault.
- `schema violation` — structured output was requested and it answered in prose.
- `timeout` — it hit the job deadline. Re-run narrower, or raise `--timeout`.
- `cancelled` — someone stopped it.

If the result says grok is still running under the job (its monitor died and the job was settled from its log), say so: the output may be incomplete, and `/grok:cancel <job-id>` stops grok. A `warning:` line about a process group means stopping the job could not be confirmed complete; pass it on.

If the job is still running, say so and suggest checking back. Do not poll in a loop.
