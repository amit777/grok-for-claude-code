#!/usr/bin/env node
// Performs one job-state write in its own process, for the interleaving tests.
//
//   node record-writer.mjs <op> <job-id> [arg]
//
// ops:
//   progress            what the monitor writes while grok runs
//   finalize [status]   what the monitor writes when grok has finished (default: succeeded)
//   reconcile           what status/result/wait write for a job nobody runs
//
// The test stops it at named points through GROK_TEST_GATE_DIR, GROK_TEST_GATE_NAME,
// GROK_TEST_GATES and GROK_TEST_MARKS (see plugins/grok/scripts/lib/checkpoints.mjs).
// GROK_PLUGIN_STATE_DIR is the state directory. Prints the job as this process's
// call returned it, as JSON.
const [op, jobId, arg] = process.argv.slice(2);
const jobs = await import('../../plugins/grok/scripts/lib/jobs.mjs');

const record = jobs.loadJob(jobId);
let result;
switch (op) {
  case 'progress':
    result = jobs.patchJob(jobId, { status: 'running', grokPid: 4242, grokPgid: 4242, note: 'written while grok ran' });
    break;
  case 'finalize': {
    const status = arg ?? 'succeeded';
    result = jobs.finalizeJob(record.repoKey, record.id, {
      status,
      reason: `${status} (written by writer ${process.env.GROK_TEST_GATE_NAME ?? process.pid})`,
      exitCode: status === 'succeeded' ? 0 : 1,
      signal: null,
      attempts: [{ model: 'grok-default', status, reason: status }],
      modelUsed: 'grok-default',
      usage: { total_tokens: 2 },
    });
    break;
  }
  case 'reconcile':
    result = jobs.reconcile(record);
    break;
  default:
    throw new Error(`unknown op ${op}`);
}
process.stdout.write(`${JSON.stringify(result)}\n`);
