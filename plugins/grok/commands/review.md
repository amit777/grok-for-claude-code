---
description: Review the current change with grok — bounded by construction, with no tool access by default
argument-hint: "[--base <ref>] [--paths a.js,b.js] [--include-untracked] [--with-tools] [--model <id>] [--effort low|medium|high|xhigh] [specific question]"
allowed-tools: Bash(node:*)
---

Review the working change with grok.

Arguments: $ARGUMENTS

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" review [flags] --label "review"
```

When the user asked a specific question, pass it on stdin rather than on the command line:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" review [flags] --label "review" --prompt-stdin <<'GROK_PROMPT_<random>'
<the question, verbatim>
GROK_PROMPT_<random>
```

Replace `<random>` with a new random suffix for every call (12 random hex digits, say) and use it on both lines. Make sure no line of the text is exactly the delimiter; if one is, pick another suffix. A line equal to the delimiter would end the heredoc early, and the shell would run the rest of the text as commands. Keep the delimiter quoted, so the shell expands nothing inside it.

The companion assembles the review packet itself — committed range, staged, unstaged, and untracked files — and inlines it in the prompt. **By default the run has no tools at all**: grok's built-in tools, its MCP tools and its subagents are all removed, so it cannot read or write anything outside the packet. That is a real boundary, not an instruction it might ignore.

Flag guidance:

- `--base <ref>` reviews `<ref>...HEAD`. Without it, only the working tree is reviewed.
- `--paths a.js,b.js` narrows the packet. Use it when the diff is large — the packet is capped and an oversized one is rejected rather than silently truncated.
- `--include-untracked` inlines untracked file contents. Without it they are listed by name only.
- `--with-tools` lets grok open files beyond the packet and run commands, inside grok's read-only sandbox: the kernel refuses writes outside `~/.grok` and the temp directories. Only use it when the user asks for a deeper pass. Say plainly that grok can then read anything on the machine, and that a repository under a temp directory is not protected (the result notes it).
- The question (on stdin, as above) is appended to the review.
- `--model <id>` picks the model. Otherwise, `GROK_REVIEW_MODEL` if set, then grok's own default (`grok-4.7` at high effort on a grok.com account). The result's `Model:` line names the model that ran.
- `--effort` sets the reasoning effort. grok-4.7 offers `low`, `medium`, `high` (its default) and `xhigh`; grok refuses a level the model does not offer, and the job fails with its message.

Results come back as structured findings against the plugin's schema, each labelled `verified` (grok actually ran it) or `illustrative` (it did not).

**Handling the findings — this part matters:**

- Findings marked `illustrative` are unverified hypotheses. Before you act on one, reproduce it against the real code. Reproduce the example *exactly* as given, not a paraphrase — a near-miss variant can lack the very precondition the mechanism needs.
- A failed reproduction does not automatically refute a finding; it tells you about the setup you built. If it does not fire, ask what precondition the mechanism requires and test that.
- Findings marked `verified` still deserve a check when they hinge on specific input/output values.
- If the findings say the packet was not enough to judge something (a caller outside the diff, say), re-run with `--with-tools` for that question.
- Report real defects to the user. Do not pad the list with nits to look thorough.
