import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

const models = await import('../plugins/grok/scripts/lib/models.mjs');

// Captured from `grok models` (grok 1.0.106).
const LISTING = [
  'You are logged in with grok.com.',
  '',
  'Default model: grok-4.7',
  '',
  'Available models:',
  '  * grok-4.7 (default)',
  '  - grok-4.7-build-fast',
  '  - grok-4.6',
  '  - grok-4.5',
  '',
].join('\n');

describe('parseModelList', () => {
  test("grok's own not-signed-in note is read", () => {
    assert.equal(models.parseModelList('You are not authenticated.\n').signedOut, true);
    assert.equal(models.parseModelList(LISTING).signedOut, false);
  });

  test('reads the models, the default and the sign-in', () => {
    const parsed = models.parseModelList(LISTING);
    assert.deepEqual(parsed.models.map((m) => m.id), ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5']);
    assert.equal(parsed.defaultModel, 'grok-4.7');
    assert.equal(parsed.signedInWith, 'grok.com');
    assert.equal(parsed.models[0].isDefault, true);
  });

  test('ignores noise and malformed lines', () => {
    const parsed = models.parseModelList(`${LISTING}not a model line\n  * \n  - two words here\n`);
    assert.equal(parsed.models.length, 4);
  });

  test('finds the default from the marker when the header is missing', () => {
    const parsed = models.parseModelList('Available models:\n  - grok-4.6\n  * grok-4.7 (default)\n');
    assert.equal(parsed.defaultModel, 'grok-4.7');
    assert.equal(parsed.signedInWith, null);
  });

  test('empty or missing input lists nothing', () => {
    assert.deepEqual(models.parseModelList(''), { models: [], defaultModel: null, signedInWith: null, signedOut: false });
    assert.deepEqual(models.parseModelList(undefined), { models: [], defaultModel: null, signedInWith: null, signedOut: false });
  });
});

describe('model resolution', () => {
  test('reviews take --model, then GROK_REVIEW_MODEL, then grok\'s default', () => {
    assert.deepEqual(models.resolveReviewModel({ flag: 'grok-4.6', env: 'grok-4.5' }), { model: 'grok-4.6', source: 'flag' });
    assert.deepEqual(models.resolveReviewModel({ env: ' grok-4.5 ' }), { model: 'grok-4.5', source: 'env' });
    assert.deepEqual(models.resolveReviewModel({ env: '  ' }), { model: null, source: 'grok-default' });
    assert.deepEqual(models.resolveReviewModel({ env: undefined }), { model: null, source: 'grok-default' });
  });

  test('other commands take --model, then GROK_MODEL, then grok\'s default', () => {
    assert.deepEqual(models.resolveTaskModel({ flag: 'grok-4.7-build-fast' }), { model: 'grok-4.7-build-fast', source: 'flag' });
    assert.deepEqual(models.resolveTaskModel({ env: 'grok-4.6' }), { model: 'grok-4.6', source: 'env' });
    assert.deepEqual(models.resolveTaskModel({ env: undefined }), { model: null, source: 'grok-default' });
  });
});
