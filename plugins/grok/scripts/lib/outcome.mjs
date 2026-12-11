/**
 * Outcome classification for a grok run.
 *
 * This is the most important module in the plugin. Headless grok exits 0 in
 * several cases where nothing useful happened: a tool call that needed approval
 * was refused (it prints a note on stderr and carries on), a turn limit or a
 * hook ended the run early (no `result` line at all), or the model answered in
 * prose when a JSON schema was asked for. A runtime that trusts the exit code
 * alone reports success for all of them. Everything here exists to make that
 * impossible.
 *
 * Pure functions only — no fs, no spawn — so every branch is unit testable.
 */

import { sandboxNotApplied } from './sandbox.mjs';

export const STATUS = {
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  DENIED: 'denied',
  PARTIAL_DENIED: 'partial_denied',
  SCHEMA_VIOLATION: 'schema_violation',
  EMPTY: 'empty',
  CANCELLED: 'cancelled',
  TIMEOUT: 'timeout',
};

export const TERMINAL_STATUSES = new Set(Object.values(STATUS));

/** Statuses that mean the caller got usable output. */
export const OK_STATUSES = new Set([STATUS.SUCCEEDED, STATUS.PARTIAL_DENIED]);

/**
 * Matches grok's headless refusal note, e.g.
 *   permission required: Edit calc.py was not run, as a headless run cannot ask for approval
 */
const DENIAL_PATTERN = /permission required: (.+?) was not run/i;

/** The `result` subtype grok writes when no answer fit the --json-schema. */
const SCHEMA_FAILURE_SUBTYPE = 'error_max_structured_output_retries';

/**
 * Read grok's `--output-format stream-json` stdout.
 *
 * The stream is NDJSON: a `system`/`init` line, the prompt as `user`, then
 * `assistant` messages, `thinking`, `tool_call` and `retry` lines in order, and
 * a final `result` line only when the run finished. The answer is the
 * assistant text written after the last tool call: text before a tool call is
 * narration ("I'll read the file first"). grok's own `result.result` joins all
 * of it with nothing in between, so it is kept only as a fallback.
 *
 * The returned `result` is normalized to the field names the rest of the
 * plugin uses (`response`, `structured_output`, `conversation_id`, `usage`
 * with snake_case token counts), so nothing else depends on grok's spelling.
 *
 * @param {string} text raw stdout
 * @returns {{result: object|null, resultCount: number, malformedLines: number, sessionId: string|null, model: string|null, toolCalls: number}}
 */
export function parseGrokOutput(text) {
  const out = { result: null, resultCount: 0, malformedLines: 0, sessionId: null, model: null, toolCalls: 0 };
  if (typeof text !== 'string' || text.trim() === '') return out;

  let tail = [];
  let raw = null;

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    // Non-JSON lines are not expected on stdout, but are not fatal either.
    if (!trimmed.startsWith('{')) continue;

    const event = tryParse(trimmed);
    if (!event) {
      out.malformedLines++;
      continue;
    }
    if (typeof event.session_id === 'string' && event.session_id) out.sessionId ??= event.session_id;

    switch (event.type) {
      case 'system':
        if (event.subtype === 'init' && typeof event.model === 'string' && event.model !== 'unknown') {
          out.model = event.model;
        }
        break;
      case 'tool_call':
        if (event.subtype === 'started') {
          out.toolCalls++;
          tail = [];
        }
        break;
      case 'retry':
        // The model call is sent again because its reply failed or was thrown
        // away; grok writes the text it held of that reply first. The retried
        // call writes the reply again, so the held text is not the answer.
        tail = [];
        break;
      case 'assistant':
        tail.push(messageText(event.message));
        break;
      case 'result':
        raw = event;
        out.resultCount++;
        break;
      default:
        break;
    }
  }

  if (raw) {
    out.result = normalizeResult(raw, { tail: tail.join(''), sessionId: out.sessionId, model: out.model });
    // Nothing followed the last tool call, so the response is grok's joined
    // text: the narration around its tool calls, not an answer written after them.
    out.answerAfterTools = out.toolCalls === 0 || tail.join('').trim() !== '';
  }
  return out;
}

function messageText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

function normalizeResult(raw, { tail, sessionId, model }) {
  const isError = raw.is_error === true;
  const subtype = typeof raw.subtype === 'string' ? raw.subtype : null;
  const fullText = typeof raw.result === 'string' ? raw.result : '';
  const usage = raw.usage && typeof raw.usage === 'object' ? raw.usage : null;
  return {
    status: subtype === 'success' && !isError ? 'SUCCESS' : subtype ?? 'UNKNOWN',
    subtype,
    isError,
    response: tail.trim() !== '' ? tail : fullText,
    fullText,
    structured_output: raw.structured_output,
    errors: Array.isArray(raw.errors) ? raw.errors : [],
    conversation_id: typeof raw.session_id === 'string' ? raw.session_id : sessionId,
    model,
    duration_seconds: Number.isFinite(raw.duration_ms) ? raw.duration_ms / 1000 : null,
    usage: usage
      ? {
          input_tokens: usage.inputTokens ?? null,
          output_tokens: usage.outputTokens ?? null,
          thinking_tokens: usage.reasoningTokens ?? null,
          cache_read_tokens: usage.cacheReadTokens ?? null,
        }
      : null,
  };
}

function tryParse(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

export function hasTextContent(result) {
  return typeof result?.response === 'string' && result.response.trim() !== '';
}

export function hasStructuredContent(result) {
  // Explicit null/undefined check: a schema may legitimately yield falsey
  // values (0, false, "") and those are real content, not emptiness.
  return result?.structured_output !== undefined && result?.structured_output !== null;
}

/** The first tool call grok refused for want of approval, e.g. "Edit calc.py". */
export function deniedPermissionName(stderrText) {
  return DENIAL_PATTERN.exec(stderrText ?? '')?.[1] ?? null;
}

/**
 * Classify a finished grok run.
 *
 * Terminal causes are checked before content so that a cancelled or crashed job
 * can never be reported as a success just because it happened to flush a result
 * line first.
 *
 * @param {object} input
 * @param {boolean} [input.cancelled]  cancellation was requested for this job
 * @param {boolean} [input.timedOut]   the monitor's deadline fired
 * @param {number|null} [input.exitCode]
 * @param {string|null} [input.signal] e.g. 'SIGKILL'
 * @param {string} [input.stdout]      raw stdout (stream-json NDJSON)
 * @param {string} [input.stderr]      raw stderr, kept separate to avoid tearing
 * @param {boolean} [input.schemaRequested] a --json-schema was passed
 * @param {boolean} [input.sandboxRequired] the run was promised grok's read-only sandbox
 * @returns {{status: string, reason: string, hint: string|null, warnings: string[], result: object|null, sessionId: string|null, model: string|null}}
 */
export function classifyOutcome(input = {}) {
  const {
    cancelled = false,
    timedOut = false,
    exitCode = null,
    signal = null,
    stdout = '',
    stderr = '',
    schemaRequested = false,
    sandboxRequired = false,
  } = input;

  const { result, resultCount, malformedLines, sessionId, model, answerAfterTools } = parseGrokOutput(stdout);
  const warnings = [];
  if (resultCount > 1) {
    warnings.push(`stdout contained ${resultCount} result lines; used the last one`);
  }
  if (malformedLines > 0) {
    warnings.push(`${malformedLines} unparseable JSON line(s) in stdout`);
  }
  if (result && answerAfterTools === false && hasTextContent(result)) {
    warnings.push("grok wrote nothing after its last tool call; the response is all of its text, including what it wrote between tool calls");
  }
  const unsandboxed = sandboxNotApplied(stderr);
  if (unsandboxed && !sandboxRequired) {
    // A sandbox from the user's own grok config, not one this plugin promised.
    warnings.push(`grok's sandbox was NOT enforced (${unsandboxed})`);
  }

  const done = (status, reason, hint = null) => ({ status, reason, hint, warnings, result, sessionId, model });

  // 1. Explicit cancellation always wins.
  if (cancelled) {
    return done(STATUS.CANCELLED, 'cancelled by request');
  }

  // 2. Deadline.
  if (timedOut) {
    return done(STATUS.TIMEOUT, 'exceeded the job deadline', 'raise --timeout or narrow the task');
  }

  // 3. Killed by a signal.
  if (signal) {
    return done(STATUS.FAILED, `terminated by signal ${signal}`, 'the process was killed externally');
  }

  // 4. Non-zero exit, even if a result line was written.
  if (exitCode !== 0 && exitCode !== null) {
    return done(STATUS.FAILED, `grok exited with code ${exitCode}`, tailOf(stderr));
  }

  // 5. No result line: the run did not finish (a turn limit, a hook, a crash),
  //    whatever the exit code says.
  if (!result) {
    const reason =
      malformedLines > 0
        ? 'no valid result line (output was malformed or truncated)'
        : "grok's output has no result line, so the run did not finish";
    return done(STATUS.FAILED, reason, tailOf(stderr));
  }

  // 6. grok's own verdict on the run.
  if (result.subtype === SCHEMA_FAILURE_SUBTYPE) {
    return done(
      STATUS.SCHEMA_VIOLATION,
      'a JSON schema was requested but grok gave no answer that fits it',
      result.errors.map(String).join(' | ') || 'the model answered in prose; retry or relax the schema',
    );
  }
  if (result.status !== 'SUCCESS') {
    return done(STATUS.FAILED, `grok reported ${result.subtype ?? 'an error'}`, result.errors.map(String).join(' | ') || tailOf(stderr));
  }

  // 7. The run was promised the read-only sandbox and grok ran without it. The
  //    output stays readable, but the run did not keep its promise.
  if (unsandboxed && sandboxRequired) {
    return done(
      STATUS.FAILED,
      `grok's read-only sandbox was NOT enforced (${unsandboxed}): this run could have written files`,
      'check what changed in the repository; /grok:setup says whether this machine can enforce the sandbox',
    );
  }

  // 8. A tool call was refused for want of approval. Partial output still
  //    counts: the run is incomplete even though it produced text.
  const permission = deniedPermissionName(stderr);
  if (permission) {
    const hint = `re-run with tool access ("${permission}" needed approval that a headless run cannot give)`;
    const anyContent = hasTextContent(result) || hasStructuredContent(result);
    return anyContent
      ? done(STATUS.PARTIAL_DENIED, 'produced output but a tool call was refused for want of approval', hint)
      : done(STATUS.DENIED, 'a tool call was refused for want of approval and nothing was produced', hint);
  }

  // 9. Structured output was requested but not produced.
  if (schemaRequested && !hasStructuredContent(result)) {
    return done(
      STATUS.SCHEMA_VIOLATION,
      'a JSON schema was requested but no structured_output was returned',
      'the model answered in prose; retry or relax the schema',
    );
  }

  // 10. Content validity.
  if (!hasTextContent(result) && !hasStructuredContent(result)) {
    return done(STATUS.EMPTY, 'grok returned an empty response', 'the prompt produced no output');
  }

  return done(STATUS.SUCCEEDED, 'completed');
}

function tailOf(text, lines = 3) {
  if (!text) return null;
  const kept = text.trim().split('\n').filter(Boolean).slice(-lines).join(' | ');
  return kept === '' ? null : kept;
}
