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

/** @returns {{supported: boolean|null, detail: string}} null: cannot tell */
export function sandboxSupport({ platform = process.platform, release = os.release() } = {}) {
  if (platform === 'darwin') {
    return { supported: true, detail: 'enforced by macOS Seatbelt' };
  }
  if (platform === 'linux') {
    const match = /^(\d+)\.(\d+)/.exec(release);
    if (!match) return { supported: null, detail: `kernel ${release}: cannot tell whether Landlock is available` };
    const [major, minor] = [Number(match[1]), Number(match[2])];
    const ok = major > LANDLOCK_MIN[0] || (major === LANDLOCK_MIN[0] && minor >= LANDLOCK_MIN[1]);
    return ok
      ? { supported: true, detail: `enforced by Landlock (kernel ${release}), if the kernel has it enabled` }
      : {
          supported: false,
          detail: `NOT enforced: kernel ${release} predates Landlock (5.13). --read-only, --with-tools and research run, but nothing stops a write`,
        };
  }
  return { supported: null, detail: `unknown on ${platform}` };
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
export function readOnlyWritableRoots({ home = os.homedir(), tmpdir = os.tmpdir() } = {}) {
  return [path.join(home, '.grok'), tmpdir, '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders'];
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
