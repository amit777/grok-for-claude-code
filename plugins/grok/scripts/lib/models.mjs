/**
 * Which model a run uses.
 *
 * Every command keeps grok's own default model (the account's frontier model,
 * at its recommended effort) unless a model is asked for: reviews through
 * --model or GROK_REVIEW_MODEL, everything else through --model or GROK_MODEL.
 */

const MODEL_ID = /^[a-z0-9][a-z0-9._-]*$/i;

/**
 * Parse `grok models` output:
 *
 *   You are logged in with grok.com.
 *
 *   Default model: grok-4.7
 *
 *   Available models:
 *     * grok-4.7 (default)
 *     - grok-4.7-build-fast
 *
 * @returns {{models: {id: string, isDefault: boolean}[], defaultModel: string|null, signedInWith: string|null, signedOut: boolean}}
 */
export function parseModelList(text) {
  const models = [];
  let defaultModel = null;
  let signedInWith = null;
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    const login = /^You are logged in with (.+?)\.?$/.exec(line);
    if (login) {
      signedInWith = login[1];
      continue;
    }
    const named = /^Default model:\s*(\S+)$/.exec(line);
    if (named && MODEL_ID.test(named[1])) {
      defaultModel = named[1];
      continue;
    }
    const entry = /^[*-]\s+(\S+)(\s+\(default\))?$/.exec(line);
    if (entry && MODEL_ID.test(entry[1])) {
      models.push({ id: entry[1], isDefault: Boolean(entry[2]) });
    }
  }
  defaultModel ??= models.find((model) => model.isDefault)?.id ?? null;
  const signedOut = /not (?:authenticated|logged in|signed in)/i.test(text ?? '');
  return { models, defaultModel, signedInWith, signedOut };
}

/** Review kinds: --model, then GROK_REVIEW_MODEL, then grok's default. */
export function resolveReviewModel({ flag, env = process.env.GROK_REVIEW_MODEL } = {}) {
  if (flag) return { model: flag, source: 'flag' };
  if (env && env.trim()) return { model: env.trim(), source: 'env' };
  return { model: null, source: 'grok-default' };
}

/** Other kinds: --model, then GROK_MODEL, then grok's default. */
export function resolveTaskModel({ flag, env = process.env.GROK_MODEL } = {}) {
  if (flag) return { model: flag, source: 'flag' };
  if (env && env.trim()) return { model: env.trim(), source: 'env' };
  return { model: null, source: 'grok-default' };
}
