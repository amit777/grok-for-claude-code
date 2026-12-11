---
name: grok-cli-runtime
description: Internal contract for calling the grok-companion runtime from Claude Code
user-invocable: false
---

# grok runtime contract

Use this skill only inside the `grok:grok-delegate` subagent.

## The calls

Launch the job once, in the background:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" task --background --prompt-stdin [flags] <<'GROK_PROMPT_<random>'
<task text, verbatim>
GROK_PROMPT_<random>
```

Replace `<random>` with a new random suffix for every call (12 random hex digits, say) and use it on both lines. Make sure no line of the text is exactly the delimiter; if one is, pick another suffix. A line equal to the delimiter would end the heredoc early, and the shell would run the rest of the text as commands. Keep the delimiter quoted, so the shell expands nothing inside it.

The launch returns at once and names the job: ``Started task job `job_…` in the background.`` If it says an identical job is already running, or was claimed moments ago, wait for the job id it names instead. Then wait for the job, in the foreground:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" wait <job-id>
```

| `wait` result | What to do |
|---|---|
| exit code `0` or `1` | The job finished. The output is its result, exactly as `result` prints it. Return it unchanged. |
| exit code `3`, "is still running" | `wait` reached its own timeout; the job is still running. Call `wait <job-id>` again. |
| exit code `4`, "Stopped waiting" | The `wait` process itself was stopped by a signal; the job is still running. Call `wait <job-id>` again. |
| exit code `2` | A usage error, such as a mistyped id. Return the output and stop. |

Only exit code `0` or `1` is the job's result. Never return the output of a `wait` that exited with `3` or `4` as the deliverable.

Each `wait` call returns within 150 seconds. That matters: Claude Code moves a Bash call to the background after about 180 seconds, even with a longer timeout, and a forwarder built as one long foreground call then hands back an interim "still running" message instead of the result. Leave `wait` at its default timeout, and do not run it in the background. A `wait` that gives up or is stopped never stops or cancels the job; only `cancel` or the job's `--timeout` stops it.

The subagent is a forwarder, not an orchestrator: one `task` launch, `wait` until the job is done, return the final output unchanged.

## Flags

| Flag | When |
|---|---|
| `--background` | always, on the one `task` launch |
| `--read-only` | investigation without edits. grok keeps its tools but runs in its read-only sandbox, which the kernel enforces: no writes outside `~/.grok` and the temp directories |
| `--no-tools` | no tools at all, MCP tools and subagents included. Only useful when the prompt is fully self-contained |
| `--model <id>` | the user named a model |
| `--effort low\|medium\|high\|xhigh` | the user asked for a reasoning level. grok refuses a level the model does not offer (grok-4.7: low, medium, high, xhigh) |
| `--resume last\|<id>` | the user is continuing previous grok work. `<id>` is the session id a result ends with |
| `--label <text>` | a short handle for `status` output |
| `--schema <file>` | the user wants the answer in a given JSON shape and named a JSON Schema file. grok gets it as `--json-schema`; the structured output is the result, and a prose answer comes back as `schema violation`. Never paste a schema into the task text |
| `--timeout <30s\|10m\|1h>` | on `task`: the default 30-minute job deadline is wrong for this task. Not for `wait` |

Leave `--model` and `--effort` unset unless asked. Every run uses grok's default model unless told otherwise, and the result's `Model:` line names the model that ran.

## Rules that exist for a reason

- **Never add `--resume` on your own initiative.** Resuming returns the earlier conversation's answer, which reads as a fresh result and is often about entirely different code.
- **Never launch twice, and never retry `task`.** A failed launch returns its error; a retry starts a second job doing identical work. The companion's dedup guard will usually catch it, but do not rely on that. Repeating `wait` is fine: it never stops or cancels the job.
- **Never interpolate task text into the command line.** Always the quoted heredoc with a fresh random delimiter.
- **Do not call** `review`, `adversarial-review`, `research`, `status`, `result`, `cancel`, or `doctor` from this subagent. Those belong to their own commands. `task` (once) and `wait` are the only calls.

## Reading the outcome

The companion classifies every run. `succeeded` and `partial (tool call refused)` carry usable output; everything else does not:

- `denied (tool call refused)` — a tool call needed approval that a headless run cannot give, and nothing was produced. grok itself exits 0 in this case, which is why the classification exists.
- `failed` with "the run did not finish" — grok's output has no result line (a turn limit, a hook, a crash), whatever its exit code.
- `empty response` — it ran cleanly and returned nothing.
- `schema violation` — structured output was requested, prose came back.
- `timed out` / `cancelled` / `failed` — self-explanatory; the reason line carries the detail.

Return the output as-is either way. Do not interpret, summarize, or fix it — that is the main thread's job.
