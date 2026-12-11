/**
 * Building blocks for invoking the Grok CLI (xAI's Grok Build, `grok`).
 *
 * `buildGrokArgs` is pure so the exact argv can be asserted in tests and shown
 * by `--dry-run` without spawning anything or spending tokens.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageError } from './args.mjs';
import { parseModelList } from './models.mjs';

/**
 * The prompt reaches grok through --prompt-file, so there is no ARG_MAX limit
 * to guard. This cap keeps a runaway packet from spending a large context
 * window on one request; review packets are capped well below it.
 */
export const MAX_PROMPT_BYTES = 400_000;

/**
 * How much of grok's toolset a run gets.
 *
 * - none:      every tool removed, MCP meta-tools and subagents included. The
 *              model can read nothing but the prompt. A real boundary.
 * - read-only: all tools, auto-approved, inside grok's `read-only` sandbox
 *              profile: the kernel refuses writes outside ~/.grok and the temp
 *              directories, to grok's own file tools and to every command it
 *              runs. Reads are not restricted.
 * - full:      all tools, auto-approved, no sandbox.
 */
export const TOOL_MODES = ['none', 'read-only', 'full'];

/**
 * Remove every tool: an allowlist naming one harmless built-in, which the
 * denylist then removes too (the denylist wins), plus grok's two MCP
 * meta-tools, which an allowlist alone leaves in place, and subagents. Verified
 * with grok 1.0.106: the session is offered zero tools.
 */
export const NO_TOOLS_ARGS = [
  '--tools',
  'todo_write',
  '--disallowed-tools',
  'todo_write,search_tool,use_tool,Agent',
  '--no-subagents',
  '--disable-web-search',
];

const CANDIDATE_PATHS = [
  path.join(os.homedir(), '.grok', 'bin', 'grok'),
  path.join(os.homedir(), '.local', 'bin', 'grok'),
  '/usr/local/bin/grok',
  '/opt/homebrew/bin/grok',
];

/**
 * @param {object} options
 * @param {string} options.promptFile   path of the file holding the prompt
 * @param {'none'|'read-only'|'full'} [options.toolMode]
 * @param {string} [options.model]
 * @param {string} [options.effort]
 * @param {string} [options.resume]     'last' or a session id
 * @param {string} [options.schema]     JSON Schema text (grok takes it inline, not as a path)
 * @param {string[]} [options.addDirs]
 * @returns {string[]}
 */
export function buildGrokArgs(options) {
  const { promptFile, toolMode = 'none', model, effort, resume, schema, addDirs = [] } = options;

  if (typeof promptFile !== 'string' || promptFile === '') {
    throw new UsageError('a prompt file is required');
  }
  if (!TOOL_MODES.includes(toolMode)) {
    throw new Error(`unknown tool mode ${toolMode}`);
  }
  if (resume && addDirs.length > 0) {
    // grok refuses it: a resumed session keeps the folders it was created with.
    throw new UsageError('--add-dir cannot be combined with --resume');
  }

  const args = [
    '--output-format',
    'stream-json',
    // A prompt that starts with "/" would otherwise run as a grok slash command.
    '--verbatim',
    // Every job is a one-off: nothing from one repository's job is carried into
    // another's through grok's cross-session memory.
    '--no-memory',
    '--no-auto-update',
  ];

  if (model) args.push('--model', model);
  if (effort) args.push('--reasoning-effort', effort);

  // Resume is never implicit: a resumed session can return earlier findings as
  // if they were fresh.
  if (resume === 'last') {
    args.push('--continue');
  } else if (resume) {
    args.push('--resume', resume);
  }

  if (schema) args.push('--json-schema', schema);
  for (const dir of addDirs) args.push('--add-dir', dir);

  if (toolMode === 'none') {
    args.push(...NO_TOOLS_ARGS);
  } else {
    // Headless grok refuses any tool call that needs approval (edits, most
    // shell commands) and exits 0, so a run with tools must approve them. The
    // read-only sandbox is what keeps such a run from writing.
    args.push('--always-approve');
    if (toolMode === 'read-only') args.push('--sandbox', 'read-only');
  }

  args.push('--prompt-file', promptFile);
  return args;
}

export function assertPromptSize(prompt) {
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw new UsageError('a prompt is required');
  }
  const bytes = Buffer.byteLength(prompt, 'utf8');
  if (bytes > MAX_PROMPT_BYTES) {
    throw new UsageError(
      `prompt is ${bytes} bytes, over the ${MAX_PROMPT_BYTES} byte limit`,
      'narrow the diff with --paths or --base, or split the task',
    );
  }
  return bytes;
}

export function resolveGrokBinary() {
  if (process.env.GROK_BIN) return process.env.GROK_BIN;

  try {
    // `sh -c` rather than execFileSync's `shell` option: passing args alongside
    // shell:true concatenates them unescaped (Node DEP0190).
    const found = execFileSync('/bin/sh', ['-c', 'command -v grok'], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
    if (found) return found;
  } catch {
    /* fall through to well-known locations */
  }

  for (const candidate of CANDIDATE_PATHS) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function grokVersion(binary) {
  try {
    return execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

/**
 * What `grok models` says right now: the models this account can use, its
 * default, and whether it is signed in. Used by the health check. Never throws.
 */
export function grokModels(binary) {
  const run = spawnSync(binary, ['models'], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = typeof run.stderr === 'string' ? run.stderr.trim() : '';
  if (run.error || run.status !== 0) {
    const error = stderr.split('\n').pop() || run.error?.message || `exit code ${run.status ?? run.signal}`;
    return { models: [], defaultModel: null, signedInWith: null, signedOut: /not (?:authenticated|logged in|signed in)/i.test(stderr), error };
  }
  // A signed-out grok can still list models it has cached; its own note wins.
  return { ...parseModelList(`${run.stdout}\n${stderr}`), error: null };
}
