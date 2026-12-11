import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';

import { sandboxNotApplied, sandboxSupport, writableUnderReadOnly } from '../plugins/grok/scripts/lib/sandbox.mjs';

describe('sandboxSupport', () => {
  test('macOS always has Seatbelt', () => {
    assert.equal(sandboxSupport({ platform: 'darwin', release: '25.6.0' }).supported, true);
  });

  test('Linux needs kernel 5.13 for Landlock', () => {
    assert.equal(sandboxSupport({ platform: 'linux', release: '6.8.0-45-generic' }).supported, true);
    assert.equal(sandboxSupport({ platform: 'linux', release: '5.13.0' }).supported, true);
    const old = sandboxSupport({ platform: 'linux', release: '5.10.0-28-amd64' });
    assert.equal(old.supported, false);
    assert.match(old.detail, /NOT enforced/);
  });

  test('an unreadable kernel version or another platform is unknown, not a pass', () => {
    assert.equal(sandboxSupport({ platform: 'linux', release: 'custom' }).supported, null);
    assert.equal(sandboxSupport({ platform: 'win32', release: '10.0' }).supported, null);
  });
});

describe('sandboxNotApplied', () => {
  test("reads grok's warning", () => {
    assert.equal(sandboxNotApplied('warning: sandbox could not be applied: Landlock is not supported\n'), 'Landlock is not supported');
    assert.equal(sandboxNotApplied('all good\n'), null);
    assert.equal(sandboxNotApplied(undefined), null);
  });
});

describe('writableUnderReadOnly', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-home-'));
  const roots = [path.join(home, '.grok'), '/tmp', '/var/tmp'];

  test('a folder under a writable root is reported, with the root', () => {
    assert.ok(['/tmp', fs.realpathSync('/tmp')].includes(writableUnderReadOnly('/tmp/project', roots)));
    assert.equal(writableUnderReadOnly(path.join(home, '.grok', 'x'), roots), path.join(home, '.grok'));
  });

  test('a folder outside them is protected', () => {
    assert.equal(writableUnderReadOnly('/opt/project', roots), null);
    // A prefix of a root's name is not inside it.
    assert.equal(writableUnderReadOnly('/tmpfoo/project', ['/tmp']), null);
  });

  test("symlinks are resolved, as the kernel resolves them (macOS's /tmp is /private/tmp)", () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-real-'));
    assert.ok(writableUnderReadOnly(real, [os.tmpdir()]));
  });
});
