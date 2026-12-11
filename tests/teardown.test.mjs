// Stopping a job stops all of it: grok and anything it started in its process
// group, including a child that ignores SIGTERM, on every path that stops a job.
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import { finalized, goneSoon, isRunning, killQuietly, rawRecord, setup, startBackground, waitFor } from './helpers.mjs';

const groupExists = (pgid) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

// Short grace so the SIGKILL escalation is quick; the companion reads it at start.
const STUBBORN = { FAKE_GROK_CHILD: 'ignore-term', GROK_KILL_GRACE_MS: '1000' };

describe('every way of stopping a job takes down its whole process group', { concurrency: true }, () => {
  test('cancel kills grok and a child of it that ignores SIGTERM', async (t) => {
    const ctx = setup({ hold: true, ...STUBBORN });
    const { jobId } = startBackground(ctx);
    const { pid, childPid } = await ctx.ready();
    t.after(() => [pid, childPid].forEach(killQuietly));

    const cancel = await ctx.runAsync(['cancel', jobId]);
    assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
    const record = await finalized(ctx, jobId);
    assert.equal(record.status, 'cancelled');
    // The monitor records the cancel only once the escalation has run.
    assert.equal(isRunning(childPid), false, 'the stubborn child was already killed when the job was recorded as cancelled');
    await goneSoon(pid, 'grok');
    await goneSoon(childPid, "grok's SIGTERM-ignoring child");
  });

  test('a job that reaches its deadline is torn down the same way', async (t) => {
    // The deadline leaves grok ten seconds to get under way: a wide margin, and if
    // it is ever missed the test says so instead of waiting on a job that is gone.
    const ctx = setup({ hold: true, ...STUBBORN });
    const { jobId } = startBackground(ctx, 'deadline work', ['--timeout', '10s']);
    const ready = await Promise.race([ctx.ready(), finalized(ctx, jobId).then(() => null)]);
    assert.ok(ready, 'grok got under way before the deadline');
    const { pid, childPid } = ready;
    t.after(() => [pid, childPid].forEach(killQuietly));

    const record = await finalized(ctx, jobId);
    assert.equal(record.status, 'timeout');
    assert.equal(isRunning(childPid), false, "the stubborn child was already killed when the timeout was recorded");
    assert.equal(groupExists(record.grokPgid), false, "nothing is left in grok's process group");
    await goneSoon(pid, 'grok');
  });

  test('when grok itself ignores SIGTERM, the escalation to SIGKILL still happens', async (t) => {
    const ctx = setup({ hold: true, ...STUBBORN, FAKE_GROK_IGNORE_TERM: '1' });
    const { jobId } = startBackground(ctx);
    const { pid, childPid } = await ctx.ready();
    t.after(() => [pid, childPid].forEach(killQuietly));

    assert.equal((await ctx.runAsync(['cancel', jobId])).status, 0);
    assert.equal((await finalized(ctx, jobId)).status, 'cancelled');
    await goneSoon(pid, 'grok');
    await goneSoon(childPid, "grok's SIGTERM-ignoring child");
  });

  test('cancel after the monitor was killed tears the group down itself', async (t) => {
    const ctx = setup({ hold: true, ...STUBBORN });
    const { jobId } = startBackground(ctx);
    const { pid, childPid } = await ctx.ready();
    t.after(() => [pid, childPid].forEach(killQuietly));
    const { monitorPid } = await waitFor(() => rawRecord(ctx.stateDir, jobId)?.supervisorPid && rawRecord(ctx.stateDir, jobId), { what: "grok's supervisor to be recorded" });
    process.kill(monitorPid, 'SIGKILL');
    await goneSoon(monitorPid, 'the monitor');

    const cancel = await ctx.runAsync(['cancel', jobId]);
    assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
    assert.match(cancel.stdout, /monitor/);
    assert.equal(rawRecord(ctx.stateDir, jobId).status, 'cancelled');
    await goneSoon(pid, 'grok');
    await goneSoon(childPid, "grok's SIGTERM-ignoring child");
  });
});

describe('a teardown that cannot finish says so', () => {
  test('a group nothing identifies any more is reported as maybe still running, in cancel, status and result', async (t) => {
    // A job recorded before supervisors existed: grok leads its own group. Its
    // monitor is gone. grok exits on SIGTERM and leaves a child that ignores it;
    // then nothing identifies the group as the job's, so it is not sent SIGKILL,
    // and every place that shows the job must say processes may remain.
    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const leader = spawn(
      process.execPath,
      ['-e', "const c = require('child_process').spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000)\"], { stdio: 'ignore' }); console.log(c.pid); setTimeout(() => {}, 60000);"],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const [line] = await once(leader.stdout, 'data');
    const childPid = Number(String(line).trim());
    leader.unref();
    t.after(() => [leader.pid, childPid].forEach(killQuietly));
    const processLib = await import('../plugins/grok/scripts/lib/process.mjs');
    const { exitedProcess } = await import('./helpers.mjs');
    const gone = await exitedProcess(processLib.startTimeOf);

    const ctx = setup({ GROK_KILL_GRACE_MS: '500' });
    const saved = process.env.GROK_PLUGIN_STATE_DIR;
    process.env.GROK_PLUGIN_STATE_DIR = ctx.stateDir;
    let record;
    try {
      const jobs = await import('../plugins/grok/scripts/lib/jobs.mjs');
      const { resolveRepoRoot } = await import('../plugins/grok/scripts/lib/git.mjs');
      record = jobs.createJob({ repoRoot: resolveRepoRoot(ctx.repo), cwd: ctx.repo, kind: 'task', prompt: 'from an older version', toolMode: 'none' });
      jobs.saveJob({
        ...record,
        status: 'running',
        monitorPid: gone.pid,
        monitorStartedAt: gone.startedAt,
        grokPgid: leader.pid,
        grokPid: leader.pid,
        grokStartedAt: processLib.startTimeOf(leader.pid),
      });
    } finally {
      process.env.GROK_PLUGIN_STATE_DIR = saved;
    }

    const cancel = await ctx.runAsync(['cancel', record.id]);
    assert.equal(cancel.status, 1, 'a cancel that may not have stopped everything does not report success');
    assert.match(cancel.stdout, /stopping it may not have finished: processes were still in process group/);
    assert.equal(isRunning(childPid), true, 'the child was not signalled once its group could not be identified');
    const stored = rawRecord(ctx.stateDir, record.id);
    assert.equal(stored.status, 'cancelled');
    assert.equal(stored.teardownIncomplete, true);
    assert.match(ctx.run(['status']).stdout, /cancelled \(processes may remain\)/);
    assert.match(ctx.run(['result', record.id]).stdout, /> warning: processes were still in process group/);
  });
});
