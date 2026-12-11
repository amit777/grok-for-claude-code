---
description: Check that the Grok CLI (grok) is installed, signed in, and usable from Claude Code
allowed-tools: Bash(node:*)
---

Run the health check:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/grok-companion.mjs" doctor
```

Report the output to the user as-is.

If any check fails, give the one specific next step rather than a list of possibilities:

- **grok binary not found** — install the Grok CLI with `curl -fsSL https://x.ai/cli/install.sh | bash` (it installs to `~/.grok/bin`). If it lives somewhere unusual, set `GROK_BIN` to its full path.
- **signed in** fails — the CLI is installed but lists no models, or says it is not signed in. Tell the user to run `grok login` (or `grok` once) in a terminal and sign in; the plugin cannot do that for them. For CI, `XAI_API_KEY` works instead.
- **state directory not writable** — report the exact error. `GROK_PLUGIN_STATE_DIR` overrides the location.

The **review model** line is informational: grok's default model, unless `GROK_REVIEW_MODEL` names another. The **read-only sandbox** line says whether grok's kernel sandbox can be enforced on this machine (macOS: always; Linux: kernel 5.13 or later). Where it cannot (Linux before 5.13, or with Landlock switched off), `--read-only`, `--with-tools` and `/grok:research` are refused rather than run unsandboxed; say so.

If every check passes, say so in one line and mention what is available: `/grok:delegate`, `/grok:review`, `/grok:adversarial-review`, `/grok:research`.
