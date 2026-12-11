import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { describe } from 'node:test';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'grok');

const readJson = (relative) => JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));

const marketplace = readJson('.claude-plugin/marketplace.json');
const plugin = readJson('plugins/grok/.claude-plugin/plugin.json');

/** Extract YAML-ish frontmatter without pulling in a parser. */
function frontmatter(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return null;

  const fields = {};
  for (const line of match[1].split('\n')) {
    const pair = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (pair) fields[pair[1]] = pair[2].trim();
  }
  return fields;
}

const commandFiles = fs
  .readdirSync(path.join(PLUGIN_DIR, 'commands'))
  .filter((name) => name.endsWith('.md'))
  .map((name) => path.join(PLUGIN_DIR, 'commands', name));

describe('marketplace manifest', () => {
  test('points at a plugin directory that exists', () => {
    for (const entry of marketplace.plugins) {
      const source = path.join(ROOT, entry.source);
      assert.ok(fs.existsSync(source), `missing plugin source ${entry.source}`);
      assert.ok(fs.existsSync(path.join(source, '.claude-plugin', 'plugin.json')));
    }
  });

  test('agrees with the plugin manifest on name and version', () => {
    const entry = marketplace.plugins.find((candidate) => candidate.name === plugin.name);
    assert.ok(entry, `marketplace has no entry for "${plugin.name}"`);
    assert.equal(entry.version, plugin.version);
  });

  test('declares an owner', () => {
    assert.ok(marketplace.owner?.name);
  });
});

describe('command files', () => {
  test('every command ships frontmatter with a description', () => {
    for (const file of commandFiles) {
      const fields = frontmatter(file);
      assert.ok(fields, `${path.basename(file)} has no frontmatter`);
      assert.ok(fields.description, `${path.basename(file)} has no description`);
    }
  });

  test('the documented command set is present', () => {
    const names = commandFiles.map((file) => path.basename(file, '.md')).sort();
    assert.deepEqual(names, ['adversarial-review', 'cancel', 'delegate', 'research', 'result', 'review', 'setup', 'status']);
  });

  test('commands invoke the companion through CLAUDE_PLUGIN_ROOT', () => {
    // A hardcoded path would break the moment the plugin is installed
    // somewhere other than this checkout.
    for (const file of commandFiles) {
      const text = fs.readFileSync(file, 'utf8');
      if (!text.includes('grok-companion.mjs')) continue;
      assert.ok(
        text.includes('${CLAUDE_PLUGIN_ROOT}'),
        `${path.basename(file)} references the companion without CLAUDE_PLUGIN_ROOT`,
      );
    }
  });
});

describe('agent and skills', () => {
  test('the delegate agent restricts itself to Bash', () => {
    const fields = frontmatter(path.join(PLUGIN_DIR, 'agents', 'grok-delegate.md'));
    assert.ok(fields, 'grok-delegate.md has no frontmatter');
    assert.equal(fields.tools, 'Bash');
  });

  test('internal skills are not user-invocable', () => {
    const skill = frontmatter(path.join(PLUGIN_DIR, 'skills', 'grok-cli-runtime', 'SKILL.md'));
    assert.equal(skill['user-invocable'], 'false');
  });

  test('every skill declares a name and description', () => {
    const skillsDir = path.join(PLUGIN_DIR, 'skills');
    for (const name of fs.readdirSync(skillsDir)) {
      const fields = frontmatter(path.join(skillsDir, name, 'SKILL.md'));
      assert.ok(fields?.name, `${name} skill has no name`);
      assert.ok(fields?.description, `${name} skill has no description`);
    }
  });
});

describe('forwarders launch in the background and wait in short calls', () => {
  // Claude Code moves a Bash call to the background after about 180 s, so a
  // forwarder built as one long foreground call returns "still running" instead
  // of the result.
  const read = (relative) => fs.readFileSync(path.join(PLUGIN_DIR, relative), 'utf8');

  for (const file of ['agents/grok-delegate.md', 'skills/grok-cli-runtime/SKILL.md']) {
    test(`${file} launches task once with --background, then calls wait until it finishes`, () => {
      const text = read(file);
      assert.match(text, /grok-companion\.mjs" task --background --prompt-stdin/);
      assert.match(text, /grok-companion\.mjs" wait <job-id>/);
      assert.match(text, /180 seconds/);
      assert.match(text, /exit code `3`/);
      // A `wait` that was itself stopped (exit code 4) is not the job's result.
      assert.match(text, /exit code `4`[^\n]*`wait <job-id>` again/);
      assert.match(text, /`0` or `1`/);
      assert.doesNotMatch(text, /[Aa]ny other exit code means/);
      assert.match(text, /[Nn]ever launch twice/);
      assert.doesNotMatch(text, /exactly \*\*one\*\* Bash call|One `task` invocation, return stdout/);
    });
  }

  test('/grok:delegate no longer promises a single Bash call', () => {
    const text = read('commands/delegate.md');
    assert.doesNotMatch(text, /exactly one Bash call/);
    assert.match(text, /`wait`/);
  });
});

describe('review findings schema', () => {
  const schema = readJson('plugins/grok/schemas/review-findings.schema.json');

  test('parses and requires findings', () => {
    assert.ok(schema.required.includes('findings'));
  });

  test('forces every finding to declare whether its evidence was executed', () => {
    const finding = schema.properties.findings.items;
    assert.ok(finding.required.includes('evidence'));
    assert.deepEqual(finding.properties.evidence.enum, ['verified', 'illustrative']);
  });

  test('requires coverage reporting so blind spots are explicit', () => {
    assert.ok(schema.required.includes('coverage'));
    assert.ok(schema.properties.coverage.required.includes('not_examined'));
  });
});

describe('release metadata', () => {
  const pkg = readJson('package.json');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

  test('package.json, plugin.json and marketplace.json agree on the version', () => {
    assert.equal(pkg.version, plugin.version);
    assert.equal(marketplace.metadata.version, plugin.version);
    assert.equal(plugin.version, '0.1.0');
  });

  test('metadata names the repository it is published from, and Opensense as author', () => {
    assert.equal(marketplace.owner.name, 'amit777');
    assert.equal(plugin.author.name, 'Opensense');
    assert.match(plugin.homepage, /github\.com\/amit777\/grok-for-claude-code/);
    assert.match(pkg.repository.url, /amit777\/grok-for-claude-code/);
    assert.match(fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8'), /Copyright \(c\) 2026 Opensense/);
  });

  test('README documents privacy and tool access', () => {
    assert.match(readme, /^## Privacy$/m);
    assert.match(readme, /^## Tool access$/m);
    assert.match(readme, /run commands and change files without asking/);
  });

  test('README install commands point at the published repository', () => {
    assert.match(readme, /\/plugin marketplace add amit777\/grok-for-claude-code/);
    assert.match(readme, /\/plugin install grok@grok-for-claude-code/);
  });

  test('a CHANGELOG entry exists for this version', () => {
    assert.match(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'), new RegExp(`^## ${plugin.version.replace(/\./g, '\\.')}`, 'm'));
  });
});

describe('getting started', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

  test('README starts with a quick start that installs grok before the plugin', () => {
    assert.match(readme, /^## Quick start$/m);
    const quick = readme.slice(readme.indexOf('## Quick start'));
    assert.match(quick, /curl -fsSL https:\/\/x\.ai\/cli\/install\.sh \| bash/);
    assert.ok(quick.indexOf('install.sh') < quick.indexOf('/plugin marketplace add'), 'install grok first');
    assert.ok(readme.indexOf('## Quick start') < readme.indexOf('## Commands'), 'quick start comes before the reference');
  });

  test('README names the agy and Codex sibling plugins', () => {
    assert.match(readme, /github\.com\/Opensenseapp\/agy-for-claude-code/);
    assert.match(readme, /codex/i);
  });

  test('README shows grok as a drop-in Codex review fallback', () => {
    assert.match(readme, /^## Using grok as a Codex review fallback$/m);
    const section = readme.slice(readme.indexOf('## Using grok as a Codex review fallback'));
    assert.match(section, /task --prompt-stdin --read-only --background --label \S+ < prompt\.md/);
    assert.match(section, /wait <job-id>/);
    assert.match(section, /`--read-only` is enforced/);
    assert.match(section, /`--no-tools`/);
  });

  test('README covers updating, uninstalling and giving feedback', () => {
    assert.match(readme, /^## Updating$/m);
    assert.match(readme, /\/plugin uninstall grok@grok-for-claude-code/);
    assert.match(readme, /github\.com\/amit777\/grok-for-claude-code\/issues/);
  });
});
