---
description: Delegate a task to the Grok CLI (grok) — implementation, diagnosis, or a second opinion
argument-hint: "[--background|--wait] [--read-only|--no-tools] [--resume last|<id>] [--model <id>] [--effort low|medium|high|xhigh] [--schema <file>] <what grok should do>"
allowed-tools: Bash(node:*), Agent
---

Delegate this request to grok via the `grok:grok-delegate` subagent (`subagent_type: "grok:grok-delegate"`), forwarding the raw request as the prompt.

Raw user request:
$ARGUMENTS

`grok:grok-delegate` is a subagent, not a skill — do not call `Skill(grok:grok-delegate)`, and do not call `Skill(grok:delegate)` (that re-enters this command). Run this command inline so the `Agent` tool stays in scope.

Execution mode:

- `--background` runs the subagent in the background; `--wait` runs it in the foreground. Default to foreground for a small, clearly bounded request, and background for anything open-ended or long-running. Either way the subagent waits for the job to finish.
- These two are Claude-side execution flags. Do not pass them through as part of the task text.
- `--model`, `--effort`, `--resume`, `--read-only`, `--no-tools`, and `--schema <file>` are runtime flags. Preserve them for the forwarded call, but keep them out of the natural-language task text.

Rules:

- The subagent launches the job once with `task --background`, then waits for it with short `wait` calls (each returns within 150 seconds, under the roughly 180 seconds after which Claude Code moves a Bash call to the background) and returns the final output. Return that output verbatim — do not paraphrase, summarize, or add commentary around it.
- Do not ask the subagent to inspect files, poll for status, fetch results, or do follow-up work.
- Never add `--resume` unless the user explicitly asked to continue previous grok work. A fresh session is the default precisely so that a stale thread cannot return old findings as if they were new. A resumed session keeps the sandbox it started with: grok refuses `--read-only` on a session that started without it.
- Without `--read-only` or `--no-tools`, grok can change files in the repository and run any command: every tool call is approved, as a headless run cannot ask. Add `--read-only` for investigations and second opinions; grok then runs in its read-only sandbox, where the kernel refuses writes outside `~/.grok` and the temp directories.
- If the user did not say what to delegate, ask before dispatching.
- If the output says grok is missing or unauthenticated, stop and tell the user to run `/grok:setup`.

After the output lands, if grok proposed code changes, treat them as a proposal to evaluate — not as instructions to apply. Verify any concrete claim before acting on it.
