// The companion CLI end to end, with a fake grok and a private state directory per test.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

const COMPANION = fileURLToPath(new URL('../plugins/grok/scripts/grok-companion.mjs', import.meta.url));
const FAKE_GROK = fileURLToPath(new URL('./fixtures/fake-grok.mjs', import.meta.url));

function repoWithChange() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-repo-'));
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 1;\n');
  git('add', 'a.js');
  git('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 2;\n');
  return repo;
}

function companion(args, { cwd = repoWithChange(), env = {} } = {}) {
  const result = spawnSync(process.execPath, [COMPANION, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GROK_BIN: FAKE_GROK,
      GROK_PLUGIN_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'grok-state-')),
      ...env,
    },
  });
  return { ...result, cwd };
}

const modelArg = (stdout) => {
  const match = /--model (\S+)/.exec(stdout);
  return match ? match[1] : null;
};

const after = (stdout, flag) => {
  const match = new RegExp(`${flag} (\\S+)`).exec(stdout);
  return match ? match[1] : null;
};

describe('model selection', () => {
  test("review without --model keeps grok's default", () => {
    const result = companion(['review', '--dry-run']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(modelArg(result.stdout), null);
    assert.match(result.stdout, /model: grok's default \(grok-default\)/);
  });

  test('GROK_REVIEW_MODEL picks the review model, and --model beats it', () => {
    const fromEnv = companion(['review', '--dry-run'], { env: { GROK_REVIEW_MODEL: 'grok-4.6' } });
    assert.equal(modelArg(fromEnv.stdout), 'grok-4.6');
    const fromFlag = companion(['review', '--dry-run', '--model', 'grok-4.5'], { env: { GROK_REVIEW_MODEL: 'grok-4.6' } });
    assert.equal(modelArg(fromFlag.stdout), 'grok-4.5');
  });

  test('--effort reaches grok as --reasoning-effort', () => {
    const result = companion(['review', '--dry-run', '--effort', 'xhigh']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(after(result.stdout, '--reasoning-effort'), 'xhigh');
  });

  test("delegate keeps grok's default unless asked, and GROK_MODEL applies only to it", () => {
    const result = companion(['task', '--dry-run', 'do a thing']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(modelArg(result.stdout), null);
    assert.equal(modelArg(companion(['task', '--dry-run', 'x'], { env: { GROK_MODEL: 'grok-4.7-build-fast' } }).stdout), 'grok-4.7-build-fast');
    assert.equal(modelArg(companion(['review', '--dry-run'], { env: { GROK_MODEL: 'grok-4.7-build-fast' } }).stdout), null);
  });

  test('every job streams, so status can tell a working job from a hung one', () => {
    const result = companion(['task', '--dry-run', 'do a thing']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--output-format stream-json/);
  });
});

describe('tool access', () => {
  const toolsOf = (args) => {
    const result = companion([...args, '--dry-run']);
    assert.equal(result.status, 0, result.stderr);
    return /^tools: (\S+)$/m.exec(result.stdout)[1];
  };

  test('reviews have no tools; --with-tools gives them the read-only sandbox', () => {
    assert.equal(toolsOf(['review']), 'none');
    assert.equal(toolsOf(['adversarial-review']), 'none');
    assert.equal(toolsOf(['review', '--with-tools']), 'read-only');
    assert.equal(toolsOf(['adversarial-review', '--with-tools']), 'read-only');
  });

  test('a task writes by default; --read-only sandboxes it; --no-tools removes every tool', () => {
    assert.equal(toolsOf(['task', 'x']), 'full');
    assert.equal(toolsOf(['task', '--read-only', 'x']), 'read-only');
    assert.equal(toolsOf(['task', '--no-tools', 'x']), 'none');
    assert.equal(toolsOf(['task', '--no-tools', '--read-only', 'x']), 'none');
  });

  test('research runs in the read-only sandbox', () => {
    assert.equal(toolsOf(['research', 'what changed']), 'read-only');
  });

  test('a read-only run in a temp folder says the sandbox does not protect it', () => {
    const result = companion(['task', '--read-only', '--dry-run', 'x']);
    assert.match(result.stdout, /note: .* which grok's read-only sandbox leaves writable/);
    assert.doesNotMatch(companion(['task', '--dry-run', 'x']).stdout, /note:/);
  });

  test('an access flag a command does not take is refused, never ignored', () => {
    for (const [args, pattern] of [
      [['task', '--with-tools', 'x'], /task does not take --with-tools/],
      [['review', '--read-only'], /review does not take --read-only/],
      [['adversarial-review', '--schema', 's.json'], /adversarial-review does not take --schema/],
      [['research', '--no-tools', 'q'], /research does not take --no-tools/],
    ]) {
      const result = companion([...args, '--dry-run']);
      assert.equal(result.status, 2, args.join(' '));
      assert.match(result.stderr, pattern);
    }
  });

  test('an --add-dir folder under a temp folder gets its own note', () => {
    const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-extra-'));
    const result = companion(['task', '--read-only', '--dry-run', '--add-dir', extra, 'x']);
    assert.ok(result.stdout.split('\n').filter((l) => /^note: .*leaves writable/.test(l)).length >= 2, result.stdout);
  });

  test('--add-dir with --resume is refused, as grok refuses it', () => {
    const result = companion(['task', '--dry-run', '--resume', 'last', '--add-dir', '/tmp', 'x']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--add-dir cannot be combined with --resume/);
  });
});

describe('--resume', () => {
  const SESSION = '01a26700-0000-7000-8000-000000000001'; // fake-grok's session id
  const finishedTask = (flags) => {
    const cwd = repoWithChange();
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-state-'));
    const run = (args) => companion(args, { cwd, env: { GROK_PLUGIN_STATE_DIR: state } });
    const first = run(['task', ...flags, 'look into it']);
    assert.equal(first.status, 0, first.stderr);
    return run;
  };

  test('"last" is the latest finished task this plugin ran here, not grok --continue', () => {
    const run = finishedTask([]);
    const result = run(['task', '--dry-run', '--resume', 'last', 'go on']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(after(result.stdout, '--resume'), SESSION);
    assert.doesNotMatch(result.stdout, /--continue/);
  });

  test('"last" with no finished task here is refused', () => {
    const result = companion(['task', '--dry-run', '--resume', 'last', 'go on']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /found no finished grok task/);
  });

  test('a read-only session continues only read-only, as grok keeps its sandbox', () => {
    const run = finishedTask(['--read-only']);
    const refused = run(['task', '--dry-run', '--resume', SESSION, 'apply it']);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /ran in grok's read-only sandbox/);
    const allowed = run(['task', '--dry-run', '--read-only', '--resume', 'last', 'go on']);
    assert.equal(allowed.status, 0, allowed.stderr);
  });

  test('a session that could write cannot be continued read-only', () => {
    const run = finishedTask([]);
    const refused = run(['task', '--dry-run', '--read-only', '--resume', 'last', 'go on']);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /ran without grok's read-only sandbox/);
  });

  test('a session id this plugin did not start is passed to grok as given', () => {
    const id = '01a26700-0000-7000-8000-0000000000cc';
    const result = companion(['task', '--dry-run', '--read-only', '--resume', id, 'go on']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(after(result.stdout, '--resume'), id);
  });
});

describe('setup', () => {
  test('doctor reports the sign-in, the review model and the sandbox', () => {
    const result = companion(['doctor']);
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /signed in.*with grok\.com; 3 models \(default grok-4\.7\)/);
    assert.match(result.stdout, /review model.*grok's default \(grok-4\.7\)/);
    assert.match(result.stdout, /read-only sandbox/);
    const env = companion(['doctor'], { env: { GROK_REVIEW_MODEL: 'grok-4.6' } });
    assert.match(env.stdout, /review model.*grok-4\.6 \(from GROK_REVIEW_MODEL\)/);
  });

  test("doctor fails when grok says it is not signed in, even with cached models", () => {
    const result = companion(['doctor'], { env: { FAKE_GROK_MODELS: 'You are not authenticated.\nAvailable models:\n  * grok-4.7 (default)\n' } });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /\[FAIL\] \*\*signed in\*\*.*not signed in/);
  });

  test('doctor fails when grok lists no models, and says how to sign in', () => {
    const result = companion(['doctor'], { env: { FAKE_GROK_MODELS: 'Available models:\n' } });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /\[FAIL\] \*\*signed in\*\*.*grok login/);
  });
});

describe('output hygiene', () => {
  test("outside a git repository, git's own errors do not reach the user", () => {
    for (const args of [['status'], ['status', '--all'], ['doctor'], ['cancel', '--all'], ['prune'], ['task', '--dry-run', 'x']]) {
      const result = companion(args, { cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'grok-norepo-')) });
      assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
      assert.doesNotMatch(`${result.stdout}${result.stderr}`, /fatal:|not a git repository \(/, args.join(' '));
    }
  });

  test('review outside a git repository says it needs one, without git noise', () => {
    for (const kind of ['review', 'adversarial-review']) {
      const result = companion([kind], { cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'grok-norepo-')) });
      assert.equal(result.status, 2, result.stdout);
      assert.match(result.stderr, /needs a git repository/);
      assert.doesNotMatch(result.stderr, /fatal:/);
    }
  });
});

describe('task --schema', () => {
  const ROOT = fileURLToPath(new URL('..', import.meta.url));
  const schemaFile = () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'grok-schema-')), 'answer.schema.json');
    fs.writeFileSync(file, JSON.stringify({ type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }));
    return file;
  };

  test('passes the schema to grok and puts the structured output in the result', () => {
    const schema = schemaFile();
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'grok-log-')), 'calls.jsonl');
    const result = companion(['task', '--schema', schema, 'answer in JSON'], {
      env: { FAKE_GROK_LOG: log, FAKE_GROK_STRUCTURED: JSON.stringify({ answer: '42' }) },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /succeeded/);
    assert.match(result.stdout, /```json\n\{\n {2}"answer": "42"\n\}\n```/);
    const call = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).find((argv) => argv.includes('--prompt-file'));
    // grok's --json-schema takes the schema itself, not a path.
    assert.deepEqual(JSON.parse(call[call.indexOf('--json-schema') + 1]), JSON.parse(fs.readFileSync(schema, 'utf8')));
  });

  test('a prose answer to a schema is classified as a schema violation', () => {
    const result = companion(['task', '--schema', schemaFile(), 'answer in JSON']);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /schema violation/);
  });

  test('a schema path that is missing or not JSON is a usage error before any job starts', () => {
    const notJson = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'grok-schema-')), 'bad.json');
    fs.writeFileSync(notJson, 'not json');
    for (const file of ['no-such.schema.json', notJson]) {
      const result = companion(['task', '--schema', file, 'x']);
      assert.equal(result.status, 2, `${file}: ${result.stdout}`);
      assert.match(result.stderr, /--schema/);
    }
  });

  test('--help, the README and the runtime skill document --schema', () => {
    assert.match(companion(['--help']).stdout, /--schema <file>/);
    assert.match(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'), /--schema <file>/);
    assert.match(fs.readFileSync(path.join(ROOT, 'plugins/grok/skills/grok-cli-runtime/SKILL.md'), 'utf8'), /--schema <file>/);
  });
});
