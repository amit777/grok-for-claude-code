# grok-for-claude-code

A [Claude Code](https://claude.com/claude-code) plugin that brings the **Grok CLI (`grok`)**, xAI's Grok Build, into your Claude Code session. Use it for second-opinion code reviews, adversarial "should this ship?" reviews, delegated tasks with an enforced read-only mode, and research across the web and posts on X.

It is a sibling of [agy-for-claude-code](https://github.com/Opensenseapp/agy-for-claude-code) (Google's Antigravity CLI) and works alongside the Codex plugin, so one Claude Code session can hand work to several coding agents. It is a community project by [Opensense](https://github.com/Opensenseapp), not affiliated with xAI, SpaceX or Anthropic.

## Why

Claude Code is good at most of what you need. `grok` adds:

- **An independent reviewer.** A different model family reviews the change you just wrote, by default on Grok's frontier model (`grok-4.7` on a grok.com account).
- **Real boundaries.** Reviews run with every tool removed, and `--read-only` runs Grok inside its kernel-enforced sandbox, so "don't change anything" is a guarantee rather than a request.
- **Search of X.** `/grok:research` can search posts on X as well as the web, which helps when a question turns on what is being said right now.

## Quick start

You need [Claude Code](https://claude.com/claude-code), Node.js 20 or later, and macOS or Linux (WSL works).

**1. Install the Grok CLI** in a terminal. This is xAI's official installer; it puts `grok` in `~/.grok/bin`.

```bash
curl -fsSL https://x.ai/cli/install.sh | bash
grok --version
```

**2. Sign in once.** Run `grok login` (or just `grok`). It opens your browser to sign in with your grok.com account. Check that `grok models` lists models. For CI, `XAI_API_KEY` works instead.

**3. Add the plugin** inside Claude Code:

```text
/plugin marketplace add amit777/grok-for-claude-code
/plugin install grok@grok-for-claude-code
```

If the `/grok:` commands don't show up straight away, restart Claude Code.

**4. Check it:**

```text
/grok:setup
```

`/grok:setup` checks the binary, version, sign-in, the read-only sandbox and the state directory, and reports which model reviews will use. If something is missing, it names the one next step.

**5. Try a review.** In a git repository with some uncommitted changes:

```text
/grok:review
/grok:adversarial-review
```

A review usually takes under a minute.

## Requirements

- The Grok CLI (`grok`), installed and signed in, as in the quick start. Usage counts against your Grok plan.
- Node.js 20 or later.
- macOS or Linux (WSL works). Native Windows is untested: the job monitor relies on POSIX process groups. On Linux, the read-only sandbox needs kernel 5.13 or later (Landlock).

To stay on a reviewed release, pin the marketplace to a tag: `/plugin marketplace add amit777/grok-for-claude-code#v0.1.0`.

## Commands

| Command | What it does |
|---|---|
| `/grok:review` | Review the current change. **No tools at all by default** |
| `/grok:adversarial-review` | Challenge the change: the strongest reasons it should not ship yet. Ends with a verdict |
| `/grok:delegate` | Hand a task to grok: implementation, diagnosis or a second opinion |
| `/grok:research` | Web and X research with per-claim source labelling |
| `/grok:status` | List jobs and their state |
| `/grok:result` | Fetch a finished job's output |
| `/grok:cancel` | Stop a running job |
| `/grok:setup` | Health check |

Examples:

```text
/grok:review                                   # review the working tree
/grok:review --base main                       # review everything since main
/grok:adversarial-review --base main the retry and timeout paths
/grok:review --paths src/api.ts --effort low   # a quick pass on one file
/grok:delegate --read-only why does the login test flake on CI?
/grok:research "what are people reporting about the new SameSite cookie defaults?"
```

## Tool access

Every job runs with one of three levels of access, and the result's second line says which.

| Level | What grok can do | Used by |
|---|---|---|
| **no tools** | Nothing but answer. Its built-in tools, MCP tools and subagents are all removed (`--tools`/`--disallowed-tools`), so it sees only the prompt | `/grok:review` and `/grok:adversarial-review` by default; `/grok:delegate --no-tools` |
| **read-only sandbox** | Read files anywhere, run commands and search, but the kernel refuses writes outside `~/.grok` and the temp directories (`--sandbox read-only`, Seatbelt on macOS, Landlock on Linux) | `/grok:research`; `/grok:delegate --read-only`; reviews with `--with-tools` |
| **can write** | Everything: change files and run any command, with every tool call approved (`--always-approve`) | `/grok:delegate` by default |

- **`/grok:delegate` without `--read-only` lets grok run commands and change files without asking.** A headless run cannot ask, and refusing would leave grok unable to do the task. Use it in a repository you're prepared to have changed, and review what grok did afterwards.
- **The sandbox protects your repository, not your secrets.** A read-only run can still read any file your account can, and on macOS it can still reach the network. Text grok reads (a web page, a file) could try to steer it.
- **A repository under a temp directory is not protected** by the read-only sandbox, because grok's profile leaves `/tmp`, `/var/tmp` and the macOS temp folders writable. Such a run says so in a `note:` line.
- **If grok cannot apply the sandbox**, it warns and runs without it, with every tool call approved. So a read-only job refuses to start where the plugin knows the sandbox cannot work (Linux before 5.13, or with Landlock switched off), and a read-only run that grok ran without it fails, with its output kept, as `grok's read-only sandbox was NOT enforced`. `/grok:setup` says whether this machine can enforce it.
- **A resumed session keeps the sandbox it started with**, which grok will not change. So `--resume` checks the session against the job that started it: continuing a read-only session needs `--read-only`, and a session that could write cannot be continued read-only. `--resume last` is the latest finished task this plugin ran in the repository, never grok's own most recent session, which could be one you had open yourself.
- **A sandbox you set in grok's own config** (`[sandbox] profile`, `GROK_SANDBOX`) still applies to jobs that can write.

## Long-running jobs

Commands wait for their result by default. Every job runs under its own monitor process, so if the waiting command is stopped (a terminal tool's time limit, Ctrl-C, a closed terminal), the job keeps running: the command prints the job id with the commands to pick it up again and exits with code `4`. Only `/grok:cancel` or the job's `--timeout` (default 30 minutes) stops a job, and either one stops grok's whole process group: SIGTERM, then SIGKILL to anything still in it after a grace period of 12 seconds, since grok asks for more than 10 to stop its background work (`GROK_KILL_GRACE_MS` changes it). If that cannot be confirmed complete, the job says so: `/grok:status` shows it as `(processes may remain)`, and its result has a warning naming the process group.

To wait in short steps instead, start with `--background` and then wait for the id it prints. Inside Claude Code that is the call below; from a terminal, use the full command that the still-running and stopped-waiting messages print.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" wait <job-id> [--timeout 150s] [--json]
```

`wait` returns as soon as the job finishes, printing exactly what `result` prints, with the same exit code a foreground run would give. Otherwise it gives up after `--timeout`, by default 150 seconds, which keeps one call under the roughly 180 seconds after which Claude Code moves a Bash call to the background. Then it says the job is still running, how long it has run and where its log is, and exits with code `3`; run it again. A `wait` that gives up or is stopped never stops or cancels the job.

`wait`, like `status` and `result`, does write one thing: the outcome of a job that nobody is running any more. A job whose monitor exited without finalizing it is settled from its logs, and a job whose launch was interrupted before a monitor took it over is recorded as failed once it is 30 seconds old. A monitor counts as gone only on proof: its process no longer exists, or its pid now belongs to a process with a different start time. Where processes cannot be inspected (a sandbox that forbids `ps`), the job is treated as running, and `wait` times out with exit code `3` as usual.

A monitor can die while grok carries on (it was killed, say). Settling the job then records the outcome from the log as it stood, and that outcome stays, but the job does not pretend grok has stopped: `/grok:status` shows `(grok still running)`, or `(grok may still be running)` where processes cannot be inspected, and `/grok:cancel` (and `cancel --all`) still stops grok without changing the outcome. The job's deadline also still applies.

| Exit code | Meaning |
|---|---|
| `0` | The job succeeded, or produced output despite a refused tool call |
| `1` | The job failed, was denied, timed out or was cancelled; or an error |
| `2` | Usage error |
| `3` | `wait` gave up at its `--timeout`; the job keeps running |
| `4` | The waiting command was stopped by SIGTERM, SIGINT or SIGHUP; the job keeps running |

## Structured output

`task --schema <file>` passes a JSON Schema to grok (as `--json-schema`, which takes the schema text itself, so the plugin reads the file for you) and asks for an answer in that shape. Don't paste the schema into the prompt. The structured output is the result: a JSON block in the output, and `structured` in `result <id> --json`. If grok gives no answer that fits, the job is classified `schema violation` and exits with code `1`. The path is resolved from the current directory and must be a readable JSON file; that is checked before the job starts, and the schema is copied into the job so it runs with what was checked. Only `task` takes `--schema`: the reviews use the plugin's own schemas.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" task --schema answer.schema.json --prompt-stdin < question.md
```

## Using grok as a Codex review fallback

If a Codex review cannot run (its usage limit is reached, say), the same bounded review prompt file can go to grok with a one-line swap. Launch it in the background, then wait in short calls:

```bash
GROK="$(ls -d ~/.claude/plugins/cache/grok-for-claude-code/grok/* | tail -1)/scripts/grok-companion.mjs"
node "$GROK" task --prompt-stdin --read-only --background --label codex-fallback < prompt.md
node "$GROK" wait <job-id>   # repeat while it exits with code 3 (still running)
```

The path is spelled out because another plugin's agent has its own `CLAUDE_PLUGIN_ROOT`. Keep the prompt file bounded, as you would for Codex: name the files or the diff to review and say "review only, change nothing".

`--read-only` is enforced: grok keeps its tools, so it can read the repository, but runs in its read-only sandbox, where the kernel refuses writes outside `~/.grok` and the temp directories. `--no-tools` goes further: grok can then read nothing but the prompt, so the prompt has to include the diff or code itself. For a review of your working change, `/grok:review` builds that packet for you and runs with no tools by default. Add `--schema <file>` if the caller needs the findings in a fixed JSON shape.

## How the model is chosen

Every command uses grok's own default model, which on a grok.com account is `grok-4.7` at high effort, unless you ask for another:

1. `--model <id>`.
2. `GROK_REVIEW_MODEL` for `/grok:review` and `/grok:adversarial-review`; `GROK_MODEL` for the other commands.
3. grok's default.

`grok models` lists what your account has. Each result starts with a `Model:` line naming the model grok reported running, so you always know which model reviewed your code.

`--effort` sets the reasoning effort. The plugin accepts grok's levels (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), and grok refuses the ones a model does not offer: grok-4.7 offers `low`, `medium`, `high` (its default) and `xhigh`. A refused level fails the job with grok's message.

## Privacy

Everything you send through these commands goes to xAI through your Grok account: the review packet (your diff, staged and unstaged changes and, with `--include-untracked`, untracked file contents), your prompts and questions, and, for jobs with tools, whatever grok reads. Don't use it on code or data you aren't allowed to share with xAI. grok's own telemetry and trace-upload settings apply to these runs as to any other; `grok inspect` and grok's documentation describe them.

grok loads your instructions and skills the way it does in a terminal, including Claude Code's `CLAUDE.md` files, and starts the MCP servers configured for it, even for a run with no tools (which cannot call them). Every job passes `--no-memory`, so nothing from one job is carried into another through grok's cross-session memory.

Job records, including prompts, diffs and responses, are kept locally under `~/.claude/plugins/data/grok-for-claude-code/state` with `0700` directories and `0600` files. To remove finished ones, run `node "$(ls -d ~/.claude/plugins/cache/grok-for-claude-code/grok/* | tail -1)/scripts/grok-companion.mjs" prune --older-than 7d`.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `grok binary not found` | Install the Grok CLI (Quick start, step 1). If it's installed somewhere unusual, set `GROK_BIN` to its full path. |
| `signed in` fails in `/grok:setup` | grok lists no models, so it isn't signed in. Run `grok login`. |
| `unknown effort level` | The model doesn't offer that effort. grok's message lists the ones it does. |
| `unknown model id` | Run `grok models` to see what your account has. |
| `failed` with "the run did not finish" | grok's output had no result line: a turn limit, a hook in your grok config, or a crash. The stderr in the result says which. |
| "the change is too large to review" | The packet is over 300 KB. Narrow it with `--paths a.js,b.js` or `--base <ref>`. |
| `note: … leaves writable` | The repository is under a temp directory, which the read-only sandbox does not protect. Move it, or don't rely on `--read-only` there. |
| A job stays `running` | Check it with `/grok:status`. Stop it with `/grok:cancel <id>`. |
| `(grok still running)` after a finished status | The job's monitor exited while grok carried on, and the job was settled from its log. `/grok:cancel <id>` stops grok; the recorded outcome stays. |
| `(processes may remain)` | Stopping the job could not be confirmed complete. `/grok:result <id>` names the process group; look for what is left in it and stop it yourself. |
| "Stopped waiting for … job", exit code 4 | The waiting command was stopped, not the job. Run the `wait` command it printed, or fetch the output later with `/grok:result <id>`. |

## Updating

```text
/plugin marketplace update grok-for-claude-code
/plugin update grok@grok-for-claude-code
```

Then restart Claude Code. If you pinned a tag, add the marketplace again with the new tag. Release notes are in [CHANGELOG.md](CHANGELOG.md).

## Uninstalling

```text
/plugin uninstall grok@grok-for-claude-code
/plugin marketplace remove grok-for-claude-code
```

Job records stay in `~/.claude/plugins/data/grok-for-claude-code/`. Delete that folder to remove them too.

## Feedback

Found a bug, or have an idea? [Open an issue](https://github.com/amit777/grok-for-claude-code/issues). Include the output of `/grok:setup` and the job id from `/grok:status` if there is one.

## Limitations

- **No image, video or audio command.** agy's `/agy:look` and `/agy:survey` are not here: the first relies on Gemini's video and audio input, the second on its larger context window. grok can read images and PDFs in a delegated task.
- **An answer the model cut short still reads as succeeded.** grok's `stream-json` output ends a run that stopped at its output limit (`max_tokens`) or on a refusal with an ordinary `success` result, and carries no stop reason. A review that ends mid-sentence was cut short.
- **Verified against grok 1.0.106.** The CLI changes quickly; the flags this plugin relies on (`--prompt-file`, `--verbatim`, `--output-format stream-json`, `--tools`, `--disallowed-tools`, `--sandbox`, `--json-schema`) are checked by the tests only against a fake. `/grok:setup` shows the version you have.
- **Review packets are capped** at 300 KB, and prompts at 400 KB. Oversized input is rejected with a suggestion to narrow it, never silently truncated.
- **It costs money.** Every command spends tokens on your Grok plan.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `GROK_BIN` | resolved from `PATH`, then `~/.grok/bin/grok` | Path to the grok binary |
| `GROK_REVIEW_MODEL` | grok's default | Model for `/grok:review` and `/grok:adversarial-review` |
| `GROK_MODEL` | grok's default | Model for the other commands |
| `GROK_PLUGIN_STATE_DIR` | `~/.claude/plugins/data/grok-for-claude-code/state` | Where job records live |
| `GROK_STALL_MS` | `600000` | Silence before a job is *reported* as quiet (never auto-cancelled) |
| `GROK_DEDUP_WINDOW_MS` | `300000` | Window in which an identical job is treated as a duplicate |
| `GROK_KILL_GRACE_MS` | `12000` | When a job is stopped, how long its processes get between SIGTERM and SIGKILL |

grok's own variables, such as `XAI_API_KEY` and `GROK_HOME`, reach it unchanged.

Job state is stored with `0700` directories and `0600` files — prompts, diffs, and model responses all live there. `prune --older-than 7d` clears finished records (see Privacy for the full command).

## Design notes

Most of this exists because of things that go wrong in practice. The job machinery is agy-for-claude-code v0.3.0's, which was hardened against real failures; what follows is what is specific to grok, then what is shared.

### Exit code 0 is not success

Headless grok exits `0` in several cases where nothing useful happened:

- A tool call that needed approval is refused, a note goes to stderr (`permission required: Edit calc.py was not run, as a headless run cannot ask for approval`), and the run carries on.
- A turn limit or a hook ends the run: the stream simply stops, with no `result` line.
- The model answers in prose when a JSON schema was asked for.

So the runtime classifies every run itself, checking terminal causes before content: cancellation, timeout, signal, non-zero exit, a missing `result` line, grok's own error subtypes, a refused tool call, schema compliance, then content.

### The answer is the text after the last tool call

grok's `stream-json` writes text as separate `assistant` messages around each tool call, and its final `result` field joins all of it with nothing in between ("I'll read the file first.The file says…"). The plugin takes the text after the last tool call as the answer, and falls back to grok's joined text only when nothing follows the last call.

### Reviews run with no tools at all

`--tools todo_write` alone is not enough: an allowlist leaves grok's two MCP meta-tools (`search_tool`, `use_tool`) in place, so a review could still reach your MCP servers. The plugin also passes `--disallowed-tools todo_write,search_tool,use_tool,Agent` (the denylist wins over the allowlist), `--no-subagents` and `--disable-web-search`. Verified with grok 1.0.106: the session is offered zero tools, and asked to read a file it cannot.

### The prompt goes in a file, sent verbatim

The prompt is written to the job's `0600` prompt file and passed with `--prompt-file`, so there is no command-line length limit and the prompt never shows up in `ps`. `--verbatim` stops grok from treating a prompt that starts with `/` as one of its slash commands.

### Every job has a monitor

Each job, foreground or background, gets its own short-lived monitor process — not a daemon. The monitor runs grok (under a supervisor, below), owns the timeout deadline, captures the exit code and terminating signal, classifies the outcome, and records it.

Without one, nothing reaps the child: the exit code is lost the moment the launching process exits, and the runtime can only infer completion from an absent PID, which PID reuse makes unreliable. That is how jobs end up stuck at `running` forever. If a monitor dies anyway, the record reconciles from its logs the next time you list it.

Several processes write a job's state: the monitor, and the commands that settle a job nobody runs any more. So no file has two writers. The record is written only by the monitor once the job exists. The outcome is published once, from a complete file, with a hard link that fails if one is already there: the first outcome published is the one that stands, readers prefer it to the record, and nothing written afterwards changes a finished job. There is no lock, so no process ever has to decide that another one is dead, or merely slow, before it may write.

### Stopping a job stops all of it

grok runs under a small supervisor process that leads grok's process group. Whatever grok starts (its shell commands, its MCP servers) stays in that group unless it moves itself to a group of its own. When the job is stopped (cancel, or the deadline), the supervisor stops the group: SIGTERM, then SIGKILL after the grace period to whatever is left, including children that outlived grok itself. The monitor records the outcome only after that. Nothing is signalled that could be another process: while a job is being stopped, the supervisor stays alive until nothing else is left in its group, so the group it signals is always its own.

### Stopping the caller never stops the job

A foreground run only waits on the job's record; the monitor is started through a launcher that exits at once, so it has its own session and process group and no parent but init. A caller whose command timeout sends SIGTERM, a Ctrl-C, or a closed terminal ends the wait, not the job. Only `cancel` or the `--timeout` deadline stops a job.

### Duplicate jobs are structurally impossible

Jobs are fingerprinted over kind, repo, prompt, model, effort, resume target, tool access, schema and extra directories, and claimed by renaming a directory into place, which succeeds for only one claimer. An identical job already in flight returns the existing job id instead of starting a second one. `--force-new` overrides.

### Resume is never implicit

`/grok:delegate` always starts a fresh session. Continuing requires `--resume last` or `--resume <session-id>` (each result ends with its id). An implicitly resumed session returns the *previous* question's findings, which read as new results and are often about entirely different code.

### Evidence has to be labelled

Review findings carry `evidence: "verified" | "illustrative"` — did grok actually run the example, or just reason about it? Models routinely generate example inputs that fit a conclusion and were never executed. The finding can be right while every example illustrating it is invented. Treat `illustrative` as a hypothesis and reproduce it verbatim before acting.

## Development

```bash
npm test                                                        # unit and end-to-end tests with a fake grok; no network or sign-in needed
node plugins/grok/scripts/grok-companion.mjs doctor
node plugins/grok/scripts/grok-companion.mjs review --dry-run     # prints the grok argv and chosen model; runs no review
```

`--dry-run` prints the exact `grok` argv without running anything, which is what makes the command layer testable without spending tokens. End-to-end tests drive `tests/fixtures/fake-grok.mjs` through `GROK_BIN`.

## License

MIT. See [LICENSE](LICENSE).
