import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import {
  classifyOutcome,
  deniedPermissionName,
  hasStructuredContent,
  hasTextContent,
  parseGrokOutput,
  STATUS,
} from '../plugins/grok/scripts/lib/outcome.mjs';

const SESSION = '01a26700-0000-7000-8000-0000000000aa';
const line = (event) => JSON.stringify({ ...event, session_id: SESSION });
const init = (model = 'grok-4.7') => line({ type: 'system', subtype: 'init', apiKeySource: 'login', cwd: '/repo', model, permissionMode: 'default' });
const user = (text = 'Read note.txt') => line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const say = (text, extra = {}) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra });
const toolCall = (subtype) =>
  line({ type: 'tool_call', subtype, call_id: 'call-1', tool_call: { readToolCall: { args: { path: '/repo/note.txt' } } } });
const result = (overrides = {}) =>
  line({
    type: 'result',
    subtype: 'success',
    duration_ms: 4004,
    duration_api_ms: 4004,
    is_error: false,
    result: 'OK',
    request_id: 'req-1',
    usage: { inputTokens: 19418, outputTokens: 147, cacheReadTokens: 33152, cacheWriteTokens: 0, reasoningTokens: 79 },
    ...overrides,
  });

/**
 * Shaped like a real grok 1.0.106 run that read a file: narration, the tool
 * call, then the answer. grok's own `result` joins both texts with nothing in
 * between.
 */
const TOOL_RUN = [
  init(),
  user(),
  say("I'll read `note.txt` and report what it says.", { timestamp_ms: 1797023887906 }),
  toolCall('started'),
  toolCall('completed'),
  say('`note.txt` contains: secret-content-42'),
  result({ result: "I'll read `note.txt` and report what it says.`note.txt` contains: secret-content-42" }),
].join('\n');

/** The note grok prints on stderr when a tool call needed approval. */
const REAL_DENIAL_STDERR = 'permission required: Edit calc.py was not run, as a headless run cannot ask for approval\n';

const stream = (...lines) => [init(), user(), ...lines].join('\n');

describe('parseGrokOutput', () => {
  test('takes the answer after the last tool call, not the narration before it', () => {
    const { result: parsed, resultCount, toolCalls } = parseGrokOutput(TOOL_RUN);
    assert.equal(parsed.response, '`note.txt` contains: secret-content-42');
    assert.match(parsed.fullText, /^I'll read/);
    assert.equal(resultCount, 1);
    assert.equal(toolCalls, 1);
  });

  test('normalizes ids, model, duration and token counts', () => {
    const { result: parsed, sessionId, model } = parseGrokOutput(TOOL_RUN);
    assert.equal(parsed.status, 'SUCCESS');
    assert.equal(parsed.conversation_id, SESSION);
    assert.equal(sessionId, SESSION);
    assert.equal(model, 'grok-4.7');
    assert.equal(parsed.duration_seconds, 4.004);
    assert.deepEqual(parsed.usage, { input_tokens: 19418, output_tokens: 147, thinking_tokens: 79, cache_read_tokens: 33152 });
  });

  test('falls back to grok\'s joined text when nothing follows the last tool call', () => {
    const { result: parsed } = parseGrokOutput(stream(say('Done before the call.'), toolCall('started'), toolCall('completed'), result({ result: 'Done before the call.' })));
    assert.equal(parsed.response, 'Done before the call.');
  });

  test("a retried model call's held text is not part of the answer", () => {
    const stdout = stream(
      say('Here is the review: {trunc'),
      line({ type: 'retry', subtype: 'starting', attempt: 1, is_resume: false }),
      say('The real review.'),
      result({ result: 'Here is the review: {truncThe real review.' }),
    );
    assert.equal(parseGrokOutput(stdout).result.response, 'The real review.');
  });

  test('keeps the session id and model even without a result line', () => {
    const parsed = parseGrokOutput(stream(say('partial')));
    assert.equal(parsed.result, null);
    assert.equal(parsed.sessionId, SESSION);
    assert.equal(parsed.model, 'grok-4.7');
  });

  test('reads structured_output', () => {
    const { result: parsed } = parseGrokOutput(stream(say('{"answer":"4"}'), result({ result: '{"answer":"4"}', structured_output: { answer: '4' } })));
    assert.deepEqual(parsed.structured_output, { answer: '4' });
  });

  test('counts malformed lines instead of throwing', () => {
    const { result: parsed, malformedLines } = parseGrokOutput(`{"type":"assistant"\n${TOOL_RUN}`);
    assert.equal(malformedLines, 1);
    assert.ok(parsed);
  });

  test('returns nothing for empty input', () => {
    assert.deepEqual(parseGrokOutput(''), { result: null, resultCount: 0, malformedLines: 0, sessionId: null, model: null, toolCalls: 0 });
  });
});

describe('content checks', () => {
  test('hasTextContent ignores whitespace', () => {
    assert.equal(hasTextContent({ response: '   \n ' }), false);
    assert.equal(hasTextContent({ response: 'x' }), true);
  });

  test('hasStructuredContent accepts falsey values but not null', () => {
    assert.equal(hasStructuredContent({ structured_output: 0 }), true);
    assert.equal(hasStructuredContent({ structured_output: false }), true);
    assert.equal(hasStructuredContent({ structured_output: '' }), true);
    assert.equal(hasStructuredContent({ structured_output: null }), false);
    assert.equal(hasStructuredContent({}), false);
  });

  test('deniedPermissionName reads the refused call', () => {
    assert.equal(deniedPermissionName(REAL_DENIAL_STDERR), 'Edit calc.py');
    assert.equal(deniedPermissionName('Error: network unreachable'), null);
  });
});

describe('classifyOutcome — terminal causes come first', () => {
  test('cancellation wins over a successful result', () => {
    assert.equal(classifyOutcome({ cancelled: true, exitCode: 0, stdout: TOOL_RUN }).status, STATUS.CANCELLED);
  });

  test('timeout wins over a successful result', () => {
    assert.equal(classifyOutcome({ timedOut: true, exitCode: 0, stdout: TOOL_RUN }).status, STATUS.TIMEOUT);
  });

  test('a signal is a failure', () => {
    const outcome = classifyOutcome({ signal: 'SIGKILL', stdout: TOOL_RUN });
    assert.equal(outcome.status, STATUS.FAILED);
    assert.match(outcome.reason, /SIGKILL/);
  });

  test('a non-zero exit fails with stderr as the hint', () => {
    const outcome = classifyOutcome({
      exitCode: 1,
      stdout: init('no-such-model'),
      stderr: `Error: Couldn't set model 'no-such-model': Invalid params: "unknown model id". Run 'grok models' to see available models.\n`,
    });
    assert.equal(outcome.status, STATUS.FAILED);
    assert.match(outcome.reason, /code 1/);
    assert.match(outcome.hint, /unknown model id/);
  });
});

describe('classifyOutcome — result validity', () => {
  test('a stream with no result line fails, even with exit 0 and text', () => {
    // A turn limit, a hook or a crash: grok writes no result line.
    const outcome = classifyOutcome({ exitCode: 0, stdout: stream(say('half an answer')) });
    assert.equal(outcome.status, STATUS.FAILED);
    assert.match(outcome.reason, /did not finish/);
  });

  test('a result grok marks as an error fails', () => {
    const outcome = classifyOutcome({ exitCode: 0, stdout: stream(result({ subtype: 'error_during_execution', is_error: true, errors: ['boom'] })) });
    assert.equal(outcome.status, STATUS.FAILED);
    assert.match(outcome.hint, /boom/);
  });

  test('an empty answer is empty, never succeeded', () => {
    const outcome = classifyOutcome({ exitCode: 0, stdout: stream(result({ result: '' })) });
    assert.equal(outcome.status, STATUS.EMPTY);
  });

  test('a plain answer succeeds with no warnings', () => {
    const outcome = classifyOutcome({ exitCode: 0, stdout: TOOL_RUN });
    assert.equal(outcome.status, STATUS.SUCCEEDED);
    assert.deepEqual(outcome.warnings, []);
    assert.equal(outcome.sessionId, SESSION);
    assert.equal(outcome.model, 'grok-4.7');
  });
});

describe('classifyOutcome — a refused tool call', () => {
  test('output plus a refusal is partial, not clean success', () => {
    const outcome = classifyOutcome({ exitCode: 0, stdout: TOOL_RUN, stderr: REAL_DENIAL_STDERR });
    assert.equal(outcome.status, STATUS.PARTIAL_DENIED);
    assert.match(outcome.hint, /Edit calc\.py/);
  });

  test('a refusal with no output is denied', () => {
    const outcome = classifyOutcome({ exitCode: 0, stdout: stream(result({ result: '' })), stderr: REAL_DENIAL_STDERR });
    assert.equal(outcome.status, STATUS.DENIED);
  });
});

describe('classifyOutcome — schema handling', () => {
  test('grok\'s own schema failure is a schema violation', () => {
    const outcome = classifyOutcome({
      exitCode: 0,
      schemaRequested: true,
      stdout: stream(result({ subtype: 'error_max_structured_output_retries', is_error: true, errors: ['no answer fit the schema'] })),
    });
    assert.equal(outcome.status, STATUS.SCHEMA_VIOLATION);
    assert.match(outcome.hint, /no answer fit/);
  });

  test('a requested schema with no structured output is a violation', () => {
    const outcome = classifyOutcome({ exitCode: 0, schemaRequested: true, stdout: TOOL_RUN });
    assert.equal(outcome.status, STATUS.SCHEMA_VIOLATION);
  });

  test('a requested schema with structured output succeeds', () => {
    const outcome = classifyOutcome({ exitCode: 0, schemaRequested: true, stdout: stream(result({ result: '{}', structured_output: { findings: [] } })) });
    assert.equal(outcome.status, STATUS.SUCCEEDED);
  });

  test('structured output alone counts as content', () => {
    const outcome = classifyOutcome({ exitCode: 0, stdout: stream(result({ result: '', structured_output: { findings: [] } })) });
    assert.equal(outcome.status, STATUS.SUCCEEDED);
  });
});

describe('classifyOutcome — warnings', () => {
  test('several result lines are a warning; the last one is used', () => {
    const outcome = classifyOutcome({ exitCode: 0, stdout: stream(result({ result: 'first' }), result({ result: 'second' })) });
    assert.equal(outcome.result.response, 'second');
    assert.match(outcome.warnings[0], /2 result lines/);
  });

  const UNSANDBOXED = 'warning: sandbox could not be applied: Landlock is not supported by this kernel\n';

  test('a read-only run that grok ran without its sandbox fails, whatever it answered', () => {
    const outcome = classifyOutcome({ exitCode: 0, stdout: TOOL_RUN, stderr: UNSANDBOXED, sandboxRequired: true });
    assert.equal(outcome.status, STATUS.FAILED);
    assert.match(outcome.reason, /read-only sandbox was NOT enforced \(Landlock is not supported/);
    assert.equal(outcome.result.response, '`note.txt` contains: secret-content-42');
  });

  test("a sandbox from the user's own config that grok could not apply is a warning", () => {
    const outcome = classifyOutcome({ exitCode: 0, stdout: TOOL_RUN, stderr: UNSANDBOXED });
    assert.equal(outcome.status, STATUS.SUCCEEDED);
    assert.ok(outcome.warnings.some((warning) => /NOT enforced \(Landlock is not supported/.test(warning)));
  });

  test('a run that wrote nothing after its last tool call says its response is the narration', () => {
    const stdout = stream(say("I'll check the file."), toolCall('started'), toolCall('completed'), result({ result: "I'll check the file." }));
    const outcome = classifyOutcome({ exitCode: 0, stdout });
    assert.ok(outcome.warnings.some((warning) => /nothing after its last tool call/.test(warning)));
    assert.deepEqual(classifyOutcome({ exitCode: 0, stdout: TOOL_RUN }).warnings, []);
  });
});
