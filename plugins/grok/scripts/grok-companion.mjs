#!/usr/bin/env node
/**
 * grok-companion — the single runtime entry point for the grok Claude Code plugin.
 *
 * Everything the slash commands do goes through here so that argument handling,
 * job bookkeeping, and outcome classification live in one tested place.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseDuration, parseFlags, UsageError, validateFlags } from './lib/args.mjs';
import { assertPromptSize, buildGrokArgs, grokModels, grokVersion, resolveGrokBinary } from './lib/grok.mjs';
import { checkpoint } from './lib/checkpoints.mjs';
import { buildDiffPacket, resolveRepoRoot } from './lib/git.mjs';
import {
  claimJob,
  createJob,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WAIT_MS,
  discardJob,
  findDuplicate,
  isTerminal,
  jobResult,
  launchMonitor,
  listJobs,
  loadJob,
  pruneJobs,
  reconcile,
  requestCancel,
  runMonitor,
  spawnMonitor,
  survivorOf,
  waitForJob,
} from './lib/jobs.mjs';
import { STATUS } from './lib/outcome.mjs';
import { assertJobId, jobPaths, newJobId, repoKeyFor, writeFileSecure } from './lib/paths.mjs';
import { resolveReviewModel, resolveTaskModel } from './lib/models.mjs';
import { adversarialReviewPrompt, delegatePrompt, researchPrompt, reviewPrompt } from './lib/prompts.mjs';
import { sandboxSupport, writableUnderReadOnly } from './lib/sandbox.mjs';
import { renderDetached, renderDoctor, renderResult, renderStatusTable, renderStillRunning } from './lib/render.mjs';

const SELF = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const REVIEW_SCHEMA = path.join(PLUGIN_ROOT, 'schemas', 'review-findings.schema.json');
const ADVERSARIAL_SCHEMA = path.join(PLUGIN_ROOT, 'schemas', 'adversarial-review.schema.json');

const USAGE = `grok-companion <command> [flags]

Commands:
  doctor                     Check that grok is installed, signed in and usable
  task <prompt>              Delegate a task to grok
  review [--base <ref>]      Review a change (no tool access by default)
  adversarial-review [focus] Challenge the change's approach and assumptions
  research <question>        Web and X research with source labelling
  status [--all] [--json]    List jobs
  result <job-id> [--json]   Show a job's output
  wait <job-id> [--timeout 150s] [--json]
                             Block until a job finishes, then print what result
                             prints. Gives up after --timeout (default 150s, under
                             the ~180 s after which Claude Code backgrounds a Bash
                             call) with exit code 3, leaving the job running
  cancel <job-id|--all>      Cancel a running job (or stop grok still running
                             under a job that was settled after its monitor died)
  prune [--older-than 7d]    Delete finished job records

Common flags:
  --background | --wait      Return at once, or wait for the result (default: wait).
                             Either way the job runs under its own monitor: if a
                             waiting run is stopped (SIGTERM, SIGINT, SIGHUP), the
                             job keeps running and the waiter exits with code 4.
  --model <id>  --effort <none|minimal|low|medium|high|xhigh|max>
                             grok refuses an effort the model does not offer
                             (grok-4.7: low, medium, high, xhigh)
  --resume last|<session-id> Continue a previous grok session
  --add-dir <path>           Extra directory grok may work in (repeatable; not
                             with --resume)
  --timeout <30s|10m|1h>     Hard deadline enforced by the job monitor
  --label <text>             Human label shown in status output
  --prompt-stdin             Read the prompt from stdin instead of argv
  --force-new                Run even if an identical job is already in flight
  --dry-run                  Print the grok argv without running anything

Tool access:
  --read-only    (task)      Keep tool access, but run inside grok's read-only
                             sandbox: the kernel refuses writes outside ~/.grok
                             and the temp directories. Reads are not limited.
  --no-tools     (task)      Remove every tool, MCP tools and subagents included.
                             The prompt must be self-contained.
  --with-tools   (review)    Let review read the repository, still inside the
                             read-only sandbox. Drops review's no-tool default.

task flags:
  --schema <file>            A JSON Schema file, passed to grok as --json-schema.
                             The structured output is the result (a JSON block;
                             "structured" with result --json). A prose answer is
                             classified "schema violation" (exit code 1).

review and adversarial-review flags:
  --base <ref>               Review <ref>...HEAD instead of the working tree
  --paths a.js,b.js          Narrow the packet
  --include-untracked        Inline untracked file contents

Exit codes:
  0  the job succeeded (or produced output despite a refused tool call)
  1  the job failed, was denied, timed out or was cancelled; or an error
  2  usage error
  3  wait gave up at its --timeout; the job keeps running
  4  the waiting process was stopped by a signal; the job keeps running
`;

/** Exit codes. 0 and 1 follow the job's outcome; the others mean it is still running. */
const EXIT = {
  OK: 0,
  FAILED: 1,
  USAGE: 2,
  /** `wait` reached its own timeout; the job keeps running. */
  STILL_RUNNING: 3,
  /** The waiting process was stopped (SIGTERM, SIGINT, SIGHUP); the job keeps running. */
  DETACHED: 4,
};

async function main() {
  const [subcommand, ...rest] = process.argv.slice(2);

  if (!subcommand || subcommand === 'help' || subcommand === '--help') {
    process.stdout.write(USAGE);
    return 0;
  }

  // Hidden: the per-job monitor re-enters here as a detached process, started
  // through `__launch` so that it has no parent but init.
  if (subcommand === '__launch') {
    const [repoKey, jobId] = rest;
    process.stdout.write(`${launchMonitor(repoKey, jobId)}\n`);
    return 0;
  }
  if (subcommand === '__monitor') {
    const [repoKey, jobId] = rest;
    await runMonitor(repoKey, jobId);
    return 0;
  }

  const { flags, positionals } = parseFlags(rest);
  validateFlags(flags);

  if (flags.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  switch (subcommand) {
    case 'doctor':
      return doctor();
    case 'task':
      return runKind('task', flags, positionals);
    case 'review':
      return runKind('review', flags, positionals);
    case 'adversarial-review':
      return runKind('adversarial-review', flags, positionals);
    case 'research':
      return runKind('research', flags, positionals);
    case 'status':
      return status(flags);
    case 'result':
      return showResult(flags, positionals);
    case 'wait':
      return waitCommand(flags, positionals);
    case 'cancel':
      return cancel(flags, positionals);
    case 'prune':
      return prune(flags);
    default:
      throw new UsageError(`unknown command "${subcommand}"`, 'run with --help for usage');
  }
}

function context() {
  const cwd = process.cwd();
  const repoRoot = resolveRepoRoot(cwd);
  return { cwd, repoRoot, repoKey: repoKeyFor(repoRoot ?? cwd) };
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function resolvePromptText(flags, positionals) {
  if (flags['prompt-stdin']) {
    const text = (await readStdin()).trim();
    if (text === '') throw new UsageError('--prompt-stdin was given but stdin was empty');
    return text;
  }
  const joined = positionals.join(' ').trim();
  if (joined === '') {
    throw new UsageError('a prompt is required', 'pass it as an argument or use --prompt-stdin');
  }
  return joined;
}

/**
 * Free text for review questions and adversarial focus: from stdin with
 * --prompt-stdin (the shell-safe path the commands document), else positionals.
 */
async function optionalText(flags, positionals) {
  if (flags['prompt-stdin']) return resolvePromptText(flags, []);
  return positionals.join(' ').trim();
}

/** The diff packet shared by review and adversarial-review. */
function reviewPacket(flags, ctx) {
  // Outside a repository every git call below would fail and print its own
  // usage text; say what is wrong instead.
  if (!ctx.repoRoot) {
    throw new UsageError(
      'review needs a git repository',
      `${ctx.cwd} is not inside one; run it from the repository whose change you want reviewed`,
    );
  }
  const paths = flags.paths ? flags.paths.split(',').map((p) => p.trim()).filter(Boolean) : [];
  const packetInfo = buildDiffPacket({
    cwd: ctx.repoRoot,
    base: flags.base,
    paths,
    includeUntracked: Boolean(flags['include-untracked']),
  });
  if (packetInfo.empty) {
    throw new UsageError(
      'no changes found to review',
      flags.base
        ? `nothing differs between ${flags.base} and HEAD`
        : 'the working tree is clean; pass --base <ref> to review committed work',
    );
  }
  // Never review a silently truncated diff: a review of part of a change reads
  // like a review of all of it.
  if (packetInfo.truncated) {
    throw new UsageError(
      'the change is too large to review in one packet (over 300 KB)',
      'narrow it with --paths a.js,b.js or review a smaller range with --base <ref>',
    );
  }
  return packetInfo;
}

/** Build the (prompt, tool mode, schema) triple for each command kind. */
async function buildRequest(kind, flags, positionals, ctx) {
  switch (kind) {
    case 'review': {
      const packetInfo = reviewPacket(flags, ctx);
      const question = await optionalText(flags, positionals);
      const questions = question ? [question] : [];
      const withTools = Boolean(flags['with-tools']);
      return {
        prompt: reviewPrompt({ packet: packetInfo.packet, questions, noTools: !withTools }),
        // Even with tools, a review never writes: it runs in the read-only sandbox.
        toolMode: withTools ? 'read-only' : 'none',
        schemaPath: REVIEW_SCHEMA,
        packet: packetInfo,
      };
    }

    case 'adversarial-review': {
      const packetInfo = reviewPacket(flags, ctx);
      const withTools = Boolean(flags['with-tools']);
      return {
        prompt: adversarialReviewPrompt({ packet: packetInfo.packet, focus: await optionalText(flags, positionals), noTools: !withTools }),
        toolMode: withTools ? 'read-only' : 'none',
        schemaPath: ADVERSARIAL_SCHEMA,
        packet: packetInfo,
      };
    }

    case 'research':
      return {
        prompt: researchPrompt({ question: await resolvePromptText(flags, positionals) }),
        // Web and X search need tools; nothing about research needs to write.
        toolMode: 'read-only',
        schemaPath: null,
      };

    case 'task':
    default:
      // --read-only keeps tool access (an investigation has to read the repo)
      // and runs grok in its read-only sandbox, which the kernel enforces.
      // --no-tools removes tool access entirely: a stronger boundary, but only
      // useful when the prompt already contains everything needed.
      return {
        prompt: delegatePrompt({
          task: await resolvePromptText(flags, positionals),
          readOnly: Boolean(flags['read-only']),
        }),
        toolMode: flags['no-tools'] ? 'none' : flags['read-only'] ? 'read-only' : 'full',
        schemaPath: flags.schema !== undefined ? schemaFile(flags.schema, ctx.cwd) : null,
      };
  }
}

/**
 * `task --schema <file>`: resolved against the working directory and checked
 * before a job starts, so a mistyped path cannot spend a run.
 */
function schemaFile(file, cwd) {
  const absolute = path.resolve(cwd, file);
  let text;
  try {
    text = fs.readFileSync(absolute, 'utf8');
  } catch (error) {
    throw new UsageError(`--schema ${file} cannot be read (${error.code ?? error.message})`, 'pass the path of a JSON Schema file');
  }
  try {
    JSON.parse(text);
  } catch {
    throw new UsageError(`--schema ${file} is not valid JSON`, 'pass the path of a JSON Schema file');
  }
  return absolute;
}

/**
 * The schema as the one-line JSON text grok takes inline (`--json-schema`
 * reads no file).
 */
function schemaText(schemaPath) {
  if (!schemaPath) return null;
  return JSON.stringify(JSON.parse(fs.readFileSync(schemaPath, 'utf8')));
}

const REVIEW_KINDS = new Set(['review', 'adversarial-review']);

/**
 * Access flags each kind does not take. Ignoring one silently would be worst
 * for `--with-tools` on a task: it means the read-only sandbox on a review, and
 * a task without --read-only can write.
 */
const FOREIGN_FLAGS = {
  task: { 'with-tools': 'task has tools by default; pass --read-only for the read-only sandbox, or --no-tools for none' },
  review: {
    'read-only': 'reviews run with no tools; --with-tools gives them the read-only sandbox',
    'no-tools': 'reviews already run with no tools',
    schema: 'reviews use their own schema; --schema is for task',
  },
  research: {
    'with-tools': 'research always runs in the read-only sandbox',
    'read-only': 'research always runs in the read-only sandbox',
    'no-tools': 'research needs tools to search; ask a task with --no-tools instead',
    schema: '--schema is for task',
  },
};
FOREIGN_FLAGS['adversarial-review'] = FOREIGN_FLAGS.review;

function refuseForeignFlags(kind, flags) {
  for (const [flag, hint] of Object.entries(FOREIGN_FLAGS[kind] ?? {})) {
    if (flags[flag] !== undefined) throw new UsageError(`${kind} does not take --${flag}`, hint);
  }
}

/**
 * The session to resume. "last" is the latest finished grok task this plugin ran
 * in this repository, never grok's own --continue, which picks grok's most recent
 * session here: possibly a review job, or one you had open yourself.
 *
 * grok keeps a resumed session in the sandbox it started with, so a session this
 * plugin ran is checked first: an access level the session cannot have is
 * refused here, instead of failing in grok or running with less access than the
 * result would claim.
 */
function resolveResume(value, toolMode, ctx) {
  if (!value) return null;
  const finished = listJobs({ repoKey: ctx.repoKey }).filter((job) => job.conversationId && isTerminal(job.status));
  const earlier = value === 'last' ? finished.find((job) => job.kind === 'task') : finished.find((job) => job.conversationId === value);
  if (!earlier) {
    if (value === 'last') {
      throw new UsageError('--resume last found no finished grok task in this repository', 'pass the session id that a result ends with');
    }
    return value; // a session from elsewhere: grok decides
  }
  const sandboxed = earlier.toolMode === 'read-only';
  if (sandboxed && toolMode !== 'read-only') {
    throw new UsageError(
      `session ${earlier.conversationId} ran in grok's read-only sandbox, and grok keeps a resumed session in it`,
      'add --read-only to continue it read-only, or drop --resume to start a session that can change files',
    );
  }
  if (!sandboxed && toolMode === 'read-only') {
    throw new UsageError(
      `session ${earlier.conversationId} ran without grok's read-only sandbox, and grok will not add it to a resumed session`,
      'drop --read-only to continue it, or drop --resume to start a read-only session',
    );
  }
  return earlier.conversationId;
}

/**
 * The read-only sandbox leaves ~/.grok and the temp directories writable, so it
 * does not protect a repository that lives in one of them. Say so up front
 * rather than let a read-only run look safer than it is.
 */
function sandboxNotes(toolMode, ctx, addDirs = []) {
  if (toolMode !== 'read-only') return [];
  const notes = [];
  for (const dir of [ctx.repoRoot ?? ctx.cwd, ...addDirs]) {
    const root = writableUnderReadOnly(dir);
    if (root) notes.push(`${dir} is under ${root}, which grok's read-only sandbox leaves writable: this run can write there`);
  }
  return notes;
}

/** Choose the model for a run: grok's default unless one is asked for. */
function selectModel(kind, flags) {
  const choice = REVIEW_KINDS.has(kind) ? resolveReviewModel({ flag: flags.model }) : resolveTaskModel({ flag: flags.model });
  return { model: choice.model, source: choice.source, effort: flags.effort ?? null };
}

async function runKind(kind, flags, positionals) {
  const ctx = context();
  refuseForeignFlags(kind, flags);
  const request = await buildRequest(kind, flags, positionals, ctx);
  const resume = resolveResume(flags.resume ?? null, request.toolMode, ctx);
  const addDirs = [...(flags['add-dir'] ?? [])].map((dir) => path.resolve(ctx.cwd, dir));

  const background = Boolean(flags.background);
  const timeoutMs = flags.timeout ? parseDuration(flags.timeout) : DEFAULT_TIMEOUT_MS;
  const selection = selectModel(kind, flags);

  // Fail closed where the read-only sandbox is known not to work: grok would
  // warn and run every tool call unsandboxed and approved. A dry run says so
  // instead, and still shows the command.
  const support = request.toolMode === 'read-only' ? sandboxSupport() : null;
  if (support?.supported === false && !flags['dry-run']) {
    throw new UsageError(
      `${kind}${kind === 'task' ? ' --read-only' : ''} needs grok's read-only sandbox, which this machine cannot enforce: ${support.detail}`,
      kind === 'task' ? 'pass --no-tools with a self-contained prompt, or run it where Landlock is available' : 'run it where Landlock is available (Linux 5.13 or later)',
    );
  }

  const spec = {
    repoRoot: ctx.repoRoot,
    cwd: ctx.cwd,
    kind,
    label: flags.label ?? null,
    prompt: request.prompt,
    toolMode: request.toolMode,
    model: selection.model,
    modelSource: selection.source,
    effort: selection.effort,
    resume,
    schemaPath: request.schemaPath,
    schema: schemaText(request.schemaPath),
    addDirs,
    timeoutMs,
    notes: [
      ...(support?.supported === false ? [`this machine cannot enforce grok's read-only sandbox (${support.detail}); without --dry-run this is refused`] : []),
      ...sandboxNotes(request.toolMode, ctx, addDirs),
    ],
  };

  if (flags['dry-run']) {
    const PROMPT_FILE = '<prompt-file>';
    const args = buildGrokArgs({
      promptFile: PROMPT_FILE,
      toolMode: spec.toolMode,
      model: spec.model,
      effort: spec.effort,
      resume: spec.resume,
      schema: spec.schema,
      addDirs: spec.addDirs,
    });
    const shown = args.map((arg) => {
      if (arg === PROMPT_FILE) return `<prompt file: ${Buffer.byteLength(spec.prompt, 'utf8')} bytes>`;
      if (spec.schema && arg === spec.schema) return `<json schema: ${Buffer.byteLength(spec.schema, 'utf8')} bytes>`;
      return arg;
    });
    process.stdout.write(`${['grok', ...shown].join(' ')}\n`);
    process.stdout.write(`\nmodel: ${spec.model ?? "grok's default"} (${spec.modelSource})\n`);
    process.stdout.write(`tools: ${spec.toolMode}\n`);
    for (const note of spec.notes) process.stdout.write(`note: ${note}\n`);
    if (request.packet) {
      process.stdout.write(`\npacket sections: ${request.packet.sections.join(', ') || 'none'}\n`);
    }
    return 0;
  }

  // Checked here, before any record exists: the monitor would otherwise hit it
  // and the job would end as a failure with a less useful message.
  assertPromptSize(spec.prompt);

  // From here on a job exists. In the foreground, a signal (the caller's
  // command timeout, Ctrl-C, a closed terminal) only ends the wait, including
  // one that lands while the monitor is still being launched.
  const guard = background ? null : detachGuard();
  let record = createJob(spec);

  if (!flags['force-new']) {
    const duplicate = findDuplicate(record.repoKey, record.fingerprint, { exclude: record.id });
    if (duplicate) {
      guard?.release();
      // Drop the job we just created, index entry included, so it cannot
      // masquerade as a real job.
      discardJob(record);
      process.stdout.write(
        `An identical ${kind} job is already running: ${duplicate.id}\n` +
          `Wait for it with \`wait ${duplicate.id}\`, check it with \`result ${duplicate.id}\`, or pass --force-new to run another.\n`,
      );
      return 0;
    }
    const claim = claimJob(record);
    if (!claim.claimed) {
      guard?.release();
      discardJob(record);
      process.stdout.write(
        `An identical ${kind} job was claimed moments ago${claim.owner?.jobId ? `: ${claim.owner.jobId}` : ''}.\n` +
          `${claim.owner?.jobId ? `Wait for it with \`wait ${claim.owner.jobId}\`, or pass` : 'Pass'} --force-new to run another anyway.\n`,
      );
      return 0;
    }
  }

  if (request.packet) {
    writeFileSecure(jobPaths(record.repoKey, record.id).packet, request.packet.packet);
  }
  checkpoint('launch');

  // Foreground and background start the job the same way: under its own
  // detached monitor. A foreground run then only waits on the record, so a
  // caller that stops waiting never stops the job.
  try {
    record = await spawnMonitor(record);
  } catch (error) {
    guard?.release();
    throw error;
  }

  if (background) {
    process.stdout.write(
      `Started ${kind} job \`${record.id}\` in the background.\n` +
        `Wait for it with \`wait ${record.id}\` (each call returns within ${Math.round(DEFAULT_WAIT_MS / 1000)}s; repeat while it is still running), ` +
        `check progress with \`status\`, or fetch output with \`result ${record.id}\`.\n`,
    );
    return 0;
  }

  return waitAndReport(record.id, { timeoutMs: null, json: false, guard });
}

/** Exit code for a finished job: 0 for usable output, 1 otherwise. */
function exitCodeFor(record) {
  return isTerminal(record.status) && record.status !== STATUS.SUCCEEDED && record.status !== STATUS.PARTIAL_DENIED
    ? EXIT.FAILED
    : EXIT.OK;
}

/** Print a finished job exactly as `result` does. */
function printFinished(record, { json = false } = {}) {
  const payload = jobResult(record);
  process.stdout.write(json ? `${JSON.stringify(payload, null, 2)}\n` : `${renderResult(payload)}\n`);
}

/** A runnable command line for this companion, e.g. `node "/…/grok-companion.mjs" wait <id>`. */
function selfCommand(...args) {
  const quoted = /["$`\\]/.test(SELF) ? `'${SELF.replace(/'/g, `'\\''`)}'` : `"${SELF}"`;
  return ['node', quoted, ...args].join(' ');
}

function nextCommands(jobId) {
  return {
    wait: selfCommand('wait', jobId),
    result: selfCommand('result', jobId),
    cancel: selfCommand('cancel', jobId),
  };
}

const DETACH_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/** Turn SIGTERM, SIGINT and SIGHUP into "stop waiting" while it is installed. */
function detachGuard() {
  const controller = new AbortController();
  const handlers = DETACH_SIGNALS.map((name) => [name, () => controller.abort(name)]);
  for (const [name, handler] of handlers) process.on(name, handler);
  return {
    signal: controller.signal,
    release: () => {
      for (const [name, handler] of handlers) process.off(name, handler);
    },
  };
}

/**
 * Wait for a job and print its result. If this process is told to stop while
 * waiting, it stops waiting, says how to pick the job up again, and leaves the
 * job alone.
 */
async function waitAndReport(jobId, { timeoutMs, json, guard = detachGuard() }) {
  let outcome;
  try {
    outcome = await waitForJob(jobId, { timeoutMs, signal: guard.signal });
  } finally {
    guard.release();
  }

  switch (outcome.state) {
    // A job nobody was running any more is settled the way `status` and
    // `result` would settle it, and its outcome says so (its reason, and
    // "settledBy" in JSON): either way this prints exactly what `result` prints.
    case 'terminal':
    case 'settled':
      printFinished(outcome.record, { json });
      return exitCodeFor(outcome.record);

    case 'timeout':
      process.stdout.write(
        json
          ? `${JSON.stringify(stillRunningPayload(outcome), null, 2)}\n`
          : `${renderStillRunning(outcome.record, { waitedMs: outcome.waitedMs, logs: logsOf(outcome.record), commands: nextCommands(jobId) })}\n`,
      );
      return EXIT.STILL_RUNNING;

    case 'interrupted': {
      // The caller may already be gone (a closed terminal): a failed write must
      // not turn into a crash report.
      process.stdout.on('error', () => {});
      process.stdout.write(
        json
          ? `${JSON.stringify({ ...stillRunningPayload(outcome), stoppedBy: guard.signal.reason ?? null }, null, 2)}\n`
          : `${renderDetached(outcome.record, { signal: guard.signal.reason, commands: nextCommands(jobId) })}\n`,
      );
      return EXIT.DETACHED;
    }

    case 'missing':
    default:
      throw new UsageError(
        `no job found with id ${jobId}`,
        'ids are indexed globally, so this means the record was pruned or never created',
      );
  }
}

function logsOf(record) {
  const paths = jobPaths(record.repoKey, record.id);
  return { stdout: paths.stdout, stderr: paths.stderr };
}

/** `wait --json` for a job that has not finished: what it is doing and how to pick it up. */
function stillRunningPayload({ record, waitedMs }) {
  const started = Date.parse(record?.startedAt ?? record?.createdAt);
  return {
    stillRunning: true,
    id: record?.id ?? null,
    kind: record?.kind ?? null,
    status: record?.status ?? null,
    waitedMs,
    elapsedMs: Number.isFinite(started) ? Date.now() - started : null,
    logs: record ? logsOf(record) : null,
    commands: record ? nextCommands(record.id) : null,
  };
}

/**
 * `wait <job-id>`: block until the job is terminal and print what `result`
 * prints, or give up at --timeout without touching the job.
 */
async function waitCommand(flags, positionals) {
  const jobId = positionals[0];
  if (!jobId) throw new UsageError('a job id is required', 'run `status` to list job ids');
  assertJobId(jobId);
  if (!loadJob(jobId)) {
    throw new UsageError(
      `no job found with id ${jobId}`,
      'ids are indexed globally, so this means the record was pruned or never created',
    );
  }
  const timeoutMs = flags.timeout !== undefined ? parseDuration(flags.timeout) : DEFAULT_WAIT_MS;
  return waitAndReport(jobId, { timeoutMs, json: Boolean(flags.json) });
}

function status(flags) {
  const ctx = context();
  const records = listJobs({ repoKey: ctx.repoKey, all: Boolean(flags.all) });

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
    return 0;
  }

  const header = flags.all
    ? 'grok jobs (all repositories)'
    : `grok jobs for ${ctx.repoRoot ?? ctx.cwd}`;
  process.stdout.write(`${header}\n\n${renderStatusTable(records)}\n`);
  return 0;
}

function showResult(flags, positionals) {
  const jobId = positionals[0];
  if (!jobId) throw new UsageError('a job id is required', 'run `status` to list job ids');

  const record = loadJob(jobId);
  if (!record) {
    throw new UsageError(
      `no job found with id ${jobId}`,
      'ids are indexed globally, so this means the record was pruned or never created',
    );
  }

  const settled = reconcile(record);
  if (!isTerminal(settled.status)) {
    process.stdout.write(`Job \`${settled.id}\` is still ${settled.status}. Check back with \`status\`, or wait for it with \`wait ${settled.id}\`.\n`);
    return 0;
  }

  const payload = jobResult(settled);
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`${renderResult(payload)}\n`);
  return 0;
}

async function cancel(flags, positionals) {
  const ctx = context();

  if (flags.all) {
    // Running jobs, and finished ones that were settled while grok was still running.
    const running = listJobs({ repoKey: ctx.repoKey }).filter((record) => !isTerminal(record.status) || (record.survivor && survivorOf(record)));
    if (running.length === 0) {
      process.stdout.write('No running jobs to cancel.\n');
      return 0;
    }
    for (const record of running) {
      const outcome = await requestCancel(record.id);
      process.stdout.write(`${record.id}: ${outcome.reason}\n`);
    }
    return 0;
  }

  const jobId = positionals[0];
  if (!jobId) throw new UsageError('a job id is required', 'or pass --all to cancel every running job');
  const outcome = await requestCancel(jobId);
  process.stdout.write(`${outcome.reason}\n`);
  return outcome.ok ? 0 : 1;
}

function prune(flags) {
  const ctx = context();
  const olderThanMs = parseDuration(flags['older-than'] ?? '7d') ?? 7 * 24 * 3600_000;
  const removed = pruneJobs({ repoKey: ctx.repoKey, olderThanMs, all: Boolean(flags.all) });
  process.stdout.write(`Removed ${removed} finished job record(s).\n`);
  return 0;
}

function doctor() {
  const checks = [];
  const binary = resolveGrokBinary();

  checks.push({
    name: 'grok binary',
    ok: Boolean(binary),
    detail: binary ?? 'not found on PATH (install it with `curl -fsSL https://x.ai/cli/install.sh | bash`, or set GROK_BIN)',
  });

  if (binary) {
    const version = grokVersion(binary);
    checks.push({
      name: 'grok version',
      ok: Boolean(version),
      detail: version ?? 'could not run `grok --version`',
    });

    const listing = grokModels(binary);
    checks.push({
      name: 'signed in',
      ok: listing.models.length > 0 && !listing.signedOut,
      detail: listing.signedOut
        ? 'grok says it is not signed in. Run `grok login`, or set XAI_API_KEY'
        : listing.models.length > 0
          ? `${listing.signedInWith ? `with ${listing.signedInWith}; ` : ''}${listing.models.length} models (default ${listing.defaultModel ?? listing.models[0].id})`
          : `no models listed${listing.error ? ` (${listing.error})` : ''}. Run \`grok login\`, or set XAI_API_KEY`,
    });

    const review = resolveReviewModel({});
    checks.push({
      name: 'review model',
      ok: true,
      detail: review.model ? `${review.model} (from GROK_REVIEW_MODEL)` : `grok's default${listing.defaultModel ? ` (${listing.defaultModel})` : ''}`,
    });
  }

  const sandbox = sandboxSupport();
  checks.push({
    name: 'read-only sandbox',
    // Informational: only --read-only, --with-tools and research rely on it.
    ok: true,
    detail: sandbox.detail,
  });

  const ctx = context();
  checks.push({
    name: 'repository',
    // Informational: commands also work outside a repository (review needs one).
    ok: true,
    detail: ctx.repoRoot ? `${ctx.repoRoot} → ${ctx.repoKey}` : `not a git repository; jobs will key on ${ctx.cwd}`,
  });

  let stateOk = true;
  let stateDetail;
  try {
    const probe = jobPaths(ctx.repoKey, newJobId());
    writeFileSecure(probe.record, '{}');
    fs.rmSync(probe.dir, { recursive: true, force: true });
    stateDetail = 'writable';
  } catch (error) {
    stateOk = false;
    stateDetail = `not writable: ${error.message}`;
  }
  checks.push({ name: 'state directory', ok: stateOk, detail: stateDetail });

  const report = { ok: checks.every((check) => check.ok), checks };
  process.stdout.write(`${renderDoctor(report)}\n`);
  return report.ok ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    if (error instanceof UsageError) {
      process.stderr.write(`error: ${error.message}\n`);
      if (error.hint) process.stderr.write(`hint: ${error.hint}\n`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`error: ${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
