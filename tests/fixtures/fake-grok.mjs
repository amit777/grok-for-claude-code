#!/usr/bin/env node
// A stand-in for the grok CLI, driven by environment variables:
//   FAKE_GROK_MODELS        output for `grok models` (default: a grok.com listing)
//   FAKE_GROK_RESPONSE      final answer text (default: "fake grok response")
//   FAKE_GROK_NARRATION     text written before a tool call, which is not the answer
//   FAKE_GROK_STRUCTURED    JSON to return as structured_output
//   FAKE_GROK_SCHEMA_FAIL   any value: end with grok's error_max_structured_output_retries
//   FAKE_GROK_DENY          a tool call to refuse, e.g. "Edit calc.py": grok's stderr note
//   FAKE_GROK_NO_RESULT     any value: stop without a result line (a turn limit, a hook)
//   FAKE_GROK_FAIL          an error message: print it on stderr and exit 1
//   FAKE_GROK_LOG           file that receives one JSON line of argv per call
//   FAKE_GROK_DELAY_MS      wait this long before answering a run (not `models`/`--version`)
//   FAKE_GROK_HOLD_FILE     do not answer a run until this file exists (a test releases
//                           the run by creating it), so a run cannot finish early
//   FAKE_GROK_READY_FILE    once a run is under way (child started, handlers set),
//                           write {"pid", "childPid"} to this file
//   FAKE_GROK_CHILD         `ignore-term`: start a child in grok's own process group
//                           that ignores SIGTERM, as a stubborn tool process would
//   FAKE_GROK_IGNORE_TERM   any value: grok itself ignores SIGTERM
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const argv = process.argv.slice(2);
if (process.env.FAKE_GROK_LOG) fs.appendFileSync(process.env.FAKE_GROK_LOG, `${JSON.stringify(argv)}\n`);

if (argv[0] === 'models') {
  process.stdout.write(
    process.env.FAKE_GROK_MODELS ??
      'You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.7-build-fast\n  - grok-4.6\n',
  );
  process.exit(0);
}
if (argv[0] === '--version') {
  process.stdout.write('grok 1.0.106 (fake) [stable]\n');
  process.exit(0);
}

const flag = (name) => {
  const index = argv.indexOf(name);
  return index === -1 ? null : argv[index + 1];
};
const sessionId = '01a26700-0000-7000-8000-000000000001';
const model = flag('--model') ?? 'grok-4.7';
const emit = (event) => process.stdout.write(`${JSON.stringify({ ...event, session_id: sessionId })}\n`);

// Like the real CLI, the prompt is read from --prompt-file before anything runs.
const promptFile = flag('--prompt-file');
const prompt = promptFile ? fs.readFileSync(promptFile, 'utf8') : '';

if (process.env.FAKE_GROK_FAIL) {
  emit({ type: 'system', subtype: 'init', apiKeySource: 'login', cwd: process.cwd(), model, permissionMode: 'default' });
  process.stderr.write(`Error: ${process.env.FAKE_GROK_FAIL}\n`);
  process.exit(1);
}

if (process.env.FAKE_GROK_IGNORE_TERM) process.on('SIGTERM', () => {});

let childPid = null;
if (process.env.FAKE_GROK_CHILD === 'ignore-term') {
  // Same process group as grok (not detached). It exits on its own after two
  // minutes, so a failing test cannot leave it behind for long.
  const child = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setTimeout(() => process.exit(0), 120000);"],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  await new Promise((resolve) => child.stdout.once('data', resolve));
  child.stdout.destroy();
  child.unref();
  childPid = child.pid;
}

emit({ type: 'system', subtype: 'init', apiKeySource: 'login', cwd: process.cwd(), model, permissionMode: 'default' });
emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } });

const holdFile = process.env.FAKE_GROK_HOLD_FILE;
const delayMs = Number(process.env.FAKE_GROK_DELAY_MS ?? 0);
if (delayMs > 0 || holdFile) {
  // Stream a line first, like a real run that is working.
  emit({ type: 'thinking', subtype: 'delta', text: 'thinking', timestamp_ms: Date.now() });
}

if (process.env.FAKE_GROK_READY_FILE) {
  const ready = process.env.FAKE_GROK_READY_FILE;
  fs.writeFileSync(`${ready}.tmp`, JSON.stringify({ pid: process.pid, childPid }));
  fs.renameSync(`${ready}.tmp`, ready);
}

if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
if (holdFile) {
  const giveUpAt = Date.now() + 120_000;
  while (!fs.existsSync(holdFile) && Date.now() < giveUpAt) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const narration = process.env.FAKE_GROK_NARRATION;
if (narration) {
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: narration }] }, timestamp_ms: Date.now() });
  const call = { readToolCall: { args: { path: `${process.cwd()}/a.js` } }, startedAtMs: String(Date.now()) };
  emit({ type: 'tool_call', subtype: 'started', call_id: 'call-1', tool_call: call, timestamp_ms: Date.now() });
  emit({
    type: 'tool_call',
    subtype: 'completed',
    call_id: 'call-1',
    tool_call: { ...call, result: { success: { content: 'export const a = 1;\n', totalLines: 1 } }, completedAtMs: String(Date.now()) },
    timestamp_ms: Date.now(),
  });
}

if (process.env.FAKE_GROK_DENY) {
  process.stderr.write(`permission required: ${process.env.FAKE_GROK_DENY} was not run, as a headless run cannot ask for approval\n`);
}

const response = process.env.FAKE_GROK_RESPONSE ?? 'fake grok response';
if (response !== '') emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: response }] } });

if (process.env.FAKE_GROK_NO_RESULT) process.exit(0);

const usage = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 0, reasoningTokens: 1 };
const base = { type: 'result', duration_ms: 100, duration_api_ms: 100, request_id: 'req-fake', usage };
if (process.env.FAKE_GROK_SCHEMA_FAIL) {
  emit({ ...base, subtype: 'error_max_structured_output_retries', is_error: true, result: response, errors: ['no answer fit the schema'] });
} else {
  const result = { ...base, subtype: 'success', is_error: false, result: `${narration ?? ''}${response}` };
  if (process.env.FAKE_GROK_STRUCTURED) result.structured_output = JSON.parse(process.env.FAKE_GROK_STRUCTURED);
  emit(result);
}
