import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import { assertPromptSize, buildGrokArgs, MAX_PROMPT_BYTES, NO_TOOLS_ARGS } from '../plugins/grok/scripts/lib/grok.mjs';
import { UsageError } from '../plugins/grok/scripts/lib/args.mjs';

const base = { promptFile: '/state/job/prompt.txt' };
const after = (args, flag) => args[args.indexOf(flag) + 1];

describe('buildGrokArgs', () => {
  test('streams json, sends the prompt verbatim and keeps no memory', () => {
    const args = buildGrokArgs(base);
    assert.deepEqual(args.slice(0, 2), ['--output-format', 'stream-json']);
    for (const flag of ['--verbatim', '--no-memory', '--no-auto-update']) assert.ok(args.includes(flag), flag);
  });

  test('reads the prompt from its file, last, and never puts it in argv', () => {
    const args = buildGrokArgs(base);
    assert.deepEqual(args.slice(-2), ['--prompt-file', '/state/job/prompt.txt']);
    assert.ok(!args.includes('-p'));
  });

  test('defaults to no tools: every tool, MCP meta-tools and subagents removed', () => {
    const args = buildGrokArgs(base);
    assert.equal(after(args, '--tools'), 'todo_write');
    // The denylist wins over the allowlist, so the session is offered nothing.
    assert.deepEqual(after(args, '--disallowed-tools').split(','), ['todo_write', 'search_tool', 'use_tool', 'Agent']);
    assert.ok(args.includes('--no-subagents'));
    assert.ok(args.includes('--disable-web-search'));
    assert.ok(!args.includes('--always-approve'));
    assert.ok(!args.includes('--sandbox'));
  });

  test('read-only approves tools inside the read-only sandbox', () => {
    const args = buildGrokArgs({ ...base, toolMode: 'read-only' });
    assert.ok(args.includes('--always-approve'));
    assert.equal(after(args, '--sandbox'), 'read-only');
    for (const flag of NO_TOOLS_ARGS.filter((arg) => arg.startsWith('--'))) assert.ok(!args.includes(flag), flag);
  });

  test('full tool access approves tools with no sandbox', () => {
    const args = buildGrokArgs({ ...base, toolMode: 'full' });
    assert.ok(args.includes('--always-approve'));
    assert.ok(!args.includes('--sandbox'));
    assert.ok(!args.includes('--tools'));
  });

  test('rejects an unknown tool mode and a missing prompt file', () => {
    assert.throws(() => buildGrokArgs({ ...base, toolMode: 'some' }), /unknown tool mode/);
    assert.throws(() => buildGrokArgs({}), UsageError);
  });

  test('never resumes implicitly', () => {
    const args = buildGrokArgs(base);
    assert.ok(!args.includes('--continue'));
    assert.ok(!args.includes('--resume'));
  });

  test('maps resume last to --continue and a session id to --resume', () => {
    assert.ok(buildGrokArgs({ ...base, resume: 'last' }).includes('--continue'));
    const id = '01a26700-0000-7000-8000-0000000000bb';
    assert.equal(after(buildGrokArgs({ ...base, resume: id }), '--resume'), id);
  });

  test('refuses --add-dir with a resume, as grok does', () => {
    assert.throws(() => buildGrokArgs({ ...base, resume: 'last', addDirs: ['/a'] }), /--add-dir cannot be combined with --resume/);
  });

  test('passes model, effort, an inline schema and add-dirs through', () => {
    const schema = '{"type":"object"}';
    const args = buildGrokArgs({ ...base, model: 'grok-4.6', effort: 'xhigh', schema, addDirs: ['/a', '/b'] });
    assert.equal(after(args, '--model'), 'grok-4.6');
    assert.equal(after(args, '--reasoning-effort'), 'xhigh');
    // grok's --json-schema takes the schema text, not a path.
    assert.equal(after(args, '--json-schema'), schema);
    assert.deepEqual(args.filter((_, i) => args[i - 1] === '--add-dir'), ['/a', '/b']);
  });
});

describe('assertPromptSize', () => {
  test('rejects an empty prompt', () => {
    assert.throws(() => assertPromptSize('  '), UsageError);
  });

  test('rejects a prompt over the byte limit with a hint', () => {
    assert.throws(() => assertPromptSize('x'.repeat(MAX_PROMPT_BYTES + 1)), (error) => error instanceof UsageError && /narrow/.test(error.hint));
  });

  test('counts bytes, not characters', () => {
    assert.equal(assertPromptSize('é'), 2);
  });
});
