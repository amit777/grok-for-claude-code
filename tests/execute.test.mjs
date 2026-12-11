// End-to-end: executeJob against a fake grok (tests/fixtures/fake-grok.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

const FAKE_GROK = fileURLToPath(new URL('./fixtures/fake-grok.mjs', import.meta.url));
process.env.GROK_BIN = FAKE_GROK;
// Never write into the real plugin state, even under plain `npm test`.
process.env.GROK_PLUGIN_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-exec-state-'));

const jobs = await import('../plugins/grok/scripts/lib/jobs.mjs');
const { STATUS } = await import('../plugins/grok/scripts/lib/outcome.mjs');

let counter = 0;
function runFake(env, spec) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'grok-exec-')), 'calls.jsonl');
  for (const key of Object.keys(process.env)) if (key.startsWith('FAKE_GROK_')) delete process.env[key];
  Object.assign(process.env, { FAKE_GROK_LOG: log, ...env });
  const record = jobs.createJob({
    repoRoot: `/fake/exec-${counter++}`,
    cwd: os.tmpdir(),
    kind: 'review',
    prompt: 'review this',
    toolMode: 'none',
    timeoutMs: 30_000,
    ...spec,
  });
  return jobs.executeJob(record.repoKey, record.id).then((finished) => ({
    finished,
    calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [],
  }));
}

const modelOf = (argv) => (argv.includes('--model') ? argv[argv.indexOf('--model') + 1] : null);

describe('a run', () => {
  test('runs grok once, with the job\'s tool mode, and records the model grok reports', async () => {
    const { finished, calls } = await runFake({}, { toolMode: 'read-only' });
    assert.equal(calls.length, 1);
    assert.equal(modelOf(calls[0]), null, "no --model: grok's default");
    assert.equal(calls[0][calls[0].indexOf('--sandbox') + 1], 'read-only');
    assert.equal(finished.status, STATUS.SUCCEEDED);
    assert.equal(finished.modelUsed, 'grok-4.7', 'the model named on the init line');
    assert.equal(finished.conversationId, '01a26700-0000-7000-8000-000000000001');
    assert.deepEqual(finished.attempts, [{ model: 'grok-4.7', status: STATUS.SUCCEEDED, reason: 'completed' }]);
  });

  test('an explicit model is passed through and recorded', async () => {
    const { finished, calls } = await runFake({}, { model: 'grok-4.6', modelSource: 'flag' });
    assert.equal(modelOf(calls[0]), 'grok-4.6');
    assert.equal(finished.modelUsed, 'grok-4.6');
  });

  test('a failed run is not retried and keeps grok\'s message', async () => {
    const { finished, calls } = await runFake(
      { FAKE_GROK_FAIL: "Couldn't set model 'nope': Invalid params: \"unknown model id\"" },
      { model: 'nope', modelSource: 'flag' },
    );
    assert.equal(calls.length, 1);
    assert.equal(finished.status, STATUS.FAILED);
    assert.match(`${finished.reason} ${finished.hint}`, /unknown model id/);
  });

  test('the schema is copied into the job and passed inline', async () => {
    const schema = JSON.stringify({ type: 'object', properties: { ok: { type: 'boolean' } } });
    const { finished, calls } = await runFake({ FAKE_GROK_STRUCTURED: '{"ok":true}' }, { schemaPath: '/somewhere/schema.json', schema });
    assert.equal(calls[0][calls[0].indexOf('--json-schema') + 1], schema);
    assert.equal(finished.status, STATUS.SUCCEEDED);
    assert.equal(jobs.jobResult(finished).structured.ok, true);
  });

  test('the answer is the text after the last tool call', async () => {
    const { finished } = await runFake({ FAKE_GROK_NARRATION: 'Let me look first.', FAKE_GROK_RESPONSE: 'The answer.' }, {});
    assert.equal(jobs.jobResult(finished).response, 'The answer.');
  });

  test('a stream without a result line is a failure', async () => {
    const { finished } = await runFake({ FAKE_GROK_NO_RESULT: '1' }, {});
    assert.equal(finished.status, STATUS.FAILED);
    assert.match(finished.reason, /did not finish/);
  });
});

describe('the job monitor', () => {
  test('a monitor that hits an error finalizes the job as failed instead of leaving it running', async () => {
    const paths = await import('../plugins/grok/scripts/lib/paths.mjs');
    const record = jobs.createJob({ repoRoot: `/fake/exec-${counter++}`, cwd: os.tmpdir(), kind: 'task', prompt: 'p', toolMode: 'none', schema: '{}' });
    // An unreadable schema makes executeJob throw before grok starts.
    fs.rmSync(paths.jobPaths(record.repoKey, record.id).schema);
    await jobs.runMonitor(record.repoKey, record.id);
    const settled = jobs.loadJob(record.id);
    assert.equal(settled.status, STATUS.FAILED);
    assert.match(settled.reason, /monitor stopped with an error/);
    assert.equal(settled.monitorPid, process.pid, 'the monitor records its own identity');
  });

  test('a failure while the monitor records itself still finalizes the job as failed', async () => {
    const record = jobs.createJob({ repoRoot: `/fake/exec-${counter++}`, cwd: os.tmpdir(), kind: 'task', prompt: 'p', toolMode: 'none' });
    let thrown = false;
    jobs.testHooks.beforeWrite = () => {
      if (thrown) return;
      thrown = true;
      throw new Error('disk full while recording the monitor');
    };
    try {
      await jobs.runMonitor(record.repoKey, record.id);
    } finally {
      jobs.testHooks.beforeWrite = null;
    }
    const settled = jobs.loadJob(record.id);
    assert.equal(settled.status, STATUS.FAILED);
    assert.match(settled.reason, /disk full while recording the monitor/);
  });

  const runCalls = (log) =>
    fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((argv) => argv.includes('--prompt-file')) : [];

  test('a monitor that finds its job already settled leaves it alone and never runs grok', async () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'grok-exec-')), 'calls.jsonl');
    process.env.FAKE_GROK_LOG = log;
    const record = jobs.createJob({ repoRoot: `/fake/exec-${counter++}`, cwd: os.tmpdir(), kind: 'task', prompt: 'p', toolMode: 'none' });
    // Its launch was given up on before this monitor got to it.
    const settled = jobs.saveJob({ ...record, status: STATUS.FAILED, reason: 'the job never started', finishedAt: new Date().toISOString() });
    await jobs.runMonitor(record.repoKey, record.id);
    assert.deepEqual(runCalls(log), []);
    assert.deepEqual(jobs.loadJob(record.id), settled);
  });

  test('a cancel requested before grok starts is honored without running grok', async () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'grok-exec-')), 'calls.jsonl');
    process.env.FAKE_GROK_LOG = log;
    const paths = await import('../plugins/grok/scripts/lib/paths.mjs');
    const record = jobs.createJob({ repoRoot: `/fake/exec-${counter++}`, cwd: os.tmpdir(), kind: 'task', prompt: 'p', toolMode: 'none' });
    paths.writeFileSecure(paths.jobPaths(record.repoKey, record.id).cancel, 'now\n');
    await jobs.runMonitor(record.repoKey, record.id);
    assert.deepEqual(runCalls(log), []);
    assert.equal(jobs.loadJob(record.id).status, STATUS.CANCELLED);
  });
});
