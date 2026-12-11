# Changelog

## 0.1.0 (2026-12-11)

First release. A port of [agy-for-claude-code](https://github.com/Opensenseapp/agy-for-claude-code) v0.3.0 to the Grok CLI (xAI's Grok Build, `grok`), verified against grok 1.0.106.

- **Commands:** `/grok:review`, `/grok:adversarial-review`, `/grok:delegate`, `/grok:research`, `/grok:status`, `/grok:result`, `/grok:cancel` and `/grok:setup`. agy's `/agy:look` and `/agy:survey` are left out: they rely on Gemini's video and audio input and its larger context window.
- **Three levels of tool access, all enforced by grok:** no tools (every built-in tool, both MCP meta-tools and subagents removed), the read-only sandbox (`--sandbox read-only`, kernel-enforced: no writes outside `~/.grok` and the temp directories), and full access with every tool call approved. Reviews default to no tools, and `--with-tools` gives them the sandbox rather than write access. `/grok:delegate --read-only` is enforced, where agy's was advisory.
- **A read-only run says when the sandbox does not protect it:** a repository under a temp directory gets a `note:`, and a run where grok could not apply the sandbox gets a warning that it could have written files. `/grok:setup` reports whether this machine can enforce it.
- **Outcome classification for grok's `stream-json`:** a stream with no `result` line fails whatever the exit code (a turn limit, a hook, a crash); a tool call refused for want of approval is `denied` or `partial`; grok's `error_max_structured_output_retries` is a `schema violation`. The answer is the text after the last tool call, not grok's joined narration.
- **The prompt goes to grok through `--prompt-file`, with `--verbatim`,** so there is no command-line length limit, the prompt stays out of `ps`, and a prompt starting with `/` is not run as a grok slash command. Every job passes `--no-memory` and `--no-auto-update`.
- **Models:** every command uses grok's default model unless `--model`, `GROK_REVIEW_MODEL` (reviews) or `GROK_MODEL` (the rest) names another, and the result names the model grok reported running. `--effort` reaches grok as `--reasoning-effort`; grok refuses a level the model does not offer.
- **`--resume last|<session-id>`** continues a grok session; `--add-dir` with `--resume` is refused up front, as grok refuses it.
- **Job dedup fingerprints include tool access, the schema and extra directories,** so a `--no-tools` run is never mistaken for an identical request with tools.
- Everything else is agy-for-claude-code v0.3.0's job machinery: a detached monitor per job, a supervisor that leads grok's process group so cancel and the deadline stop all of it, `wait` in steps under Claude Code's 180-second Bash limit, outcomes published once, and settling only on proof that nobody runs a job.
