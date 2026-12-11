/**
 * Whether grok's `read-only` sandbox profile can be enforced on this machine.
 *
 * grok applies its sandbox to its whole process with the kernel: Seatbelt on
 * macOS, Landlock on Linux 5.13 or later. Where it cannot apply a built-in
 * profile it prints `warning: sandbox could not be applied: <reason>` and runs
 * WITHOUT enforcement, so a read-only job there could write. The health check
 * says which case this machine is, and every job whose stderr carries that
 * warning says so in its result (see outcome.mjs).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LANDLOCK_MIN = [5, 13];
const LSM_FILE = '/sys/kernel/security/lsm';

/**
 * @param {object} [input] defaults to this machine
 * @param {string[]|null} [input.lsm] the active Linux security modules; null: unreadable
 * @returns {{supported: boolean|null, detail: string}} null: cannot tell
 */
export function sandboxSupport({ platform = process.platform, release = os.release(), lsm = undefined } = {}) {
  if (platform === 'darwin') {
    return { supported: true, detail: 'enforced by macOS Seatbelt' };
  }
  if (platform === 'linux') {
    const match = /^(\d+)\.(\d+)/.exec(release);
    if (!match) return { supported: null, detail: `kernel ${release}: cannot tell whether Landlock is available` };
    const [major, minor] = [Number(match[1]), Number(match[2])];
    const ok = major > LANDLOCK_MIN[0] || (major === LANDLOCK_MIN[0] && minor >= LANDLOCK_MIN[1]);
    if (!ok) {
      return { supported: false, detail: `kernel ${release} predates Landlock (5.13), so read-only jobs are refused` };
    }
    // A kernel can have Landlock built in but switched off (some WSL2 kernels).
    if (lsm === undefined) lsm = readLsm();
    if (lsm === null) return { supported: true, detail: `Landlock (kernel ${release}); cannot read the active security modules to confirm it is on` };
    return lsm.includes('landlock')
      ? { supported: true, detail: `enforced by Landlock (kernel ${release})` }
      : { supported: false, detail: `Landlock is not enabled in kernel ${release} (not in /sys/kernel/security/lsm), so read-only jobs are refused` };
  }
  return { supported: null, detail: `unknown on ${platform}` };
}

function readLsm() {
  try {
    return fs.readFileSync(LSM_FILE, 'utf8').split(',').map((name) => name.trim());
  } catch {
    return null;
  }
}

/** grok's note when a sandbox profile could not be applied, or null. */
export function sandboxNotApplied(stderrText) {
  const match = /sandbox could not be applied:?\s*(.*)/i.exec(stderrText ?? '');
  if (!match) return null;
  return match[1].trim() || 'no reason given';
}

/**
 * Folders grok's `read-only` profile leaves writable: its own home and the temp
 * directories. A repository inside one of them is not protected by it.
 */
export function readOnlyWritableRoots({ home = os.homedir(), tmpdir = os.tmpdir(), grokHome = process.env.GROK_HOME } = {}) {
  return [grokHome ? path.resolve(grokHome) : path.join(home, '.grok'), tmpdir, '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders'];
}

/** The writable root that contains `dir`, or null when the profile protects it. */
export function writableUnderReadOnly(dir, roots = readOnlyWritableRoots()) {
  const resolve = (value) => {
    try {
      return fs.realpathSync(value);
    } catch {
      return path.resolve(value);
    }
  };
  const target = resolve(dir);
  for (const root of roots) {
    for (const candidate of new Set([path.resolve(root), resolve(root)])) {
      if (target === candidate || target.startsWith(`${candidate}${path.sep}`)) return candidate;
    }
  }
  return null;
}
