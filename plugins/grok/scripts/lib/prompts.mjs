/**
 * Prompt templates.
 *
 * Two disciplines are baked in rather than left to the caller:
 *
 * 1. Bounded work. Open-ended "audit every consumer" instructions send an agent
 *    into repo-wide sweeps that overrun the runtime. Every template that allows
 *    tools states an explicit file and command budget.
 * 2. Honest evidence. Models routinely generate illustrative example inputs that
 *    fit a conclusion and were never executed. Each template demands an explicit
 *    VERIFIED / ILLUSTRATIVE label so the caller knows what to re-check.
 */

const EVIDENCE_RULE = `For every concrete example, input, or command you cite, label it VERIFIED (you actually ran it and observed the result) or ILLUSTRATIVE (you reasoned about it but did not run it). Never label something VERIFIED that you did not execute. If you cannot run something, say so plainly rather than inventing a plausible result.`;

const NO_TOOLS_RULE = `You have NO tools in this run: you cannot read files, run commands or search. Everything you need is in the review packet below. Answer entirely from it, and do not announce that you will look something up.`;

function budget({ maxFiles, maxCommands }) {
  return `Work within this budget: read at most ${maxFiles} files and run at most ${maxCommands} commands, then answer. Do NOT run repo-wide rg/grep/find sweeps — they are the single most common way this kind of task overruns and returns nothing.`;
}

export function reviewPrompt({ packet, questions = [], noTools, maxFiles = 8, maxCommands = 5 }) {
  const sections = [
    `You are reviewing a code change. Report defects; do not rewrite the code.`,
    ``,
  ];

  if (noTools) {
    sections.push(
      NO_TOOLS_RULE,
    );
  } else {
    sections.push(budget({ maxFiles, maxCommands }));
  }

  sections.push(
    ``,
    EVIDENCE_RULE,
    ``,
    `Rank findings by severity (blocking > major > minor > nit). For each, give the file, a one-sentence statement of the defect, a concrete failure scenario (inputs or state that produce the wrong result), and a suggested fix. Report only real defects — if the change looks correct, say so and return an empty findings list rather than inventing nits.`,
    ``,
  );

  if (questions.length > 0) {
    sections.push(`Answer these specific questions as well:`, ...questions.map((q, i) => `${i + 1}. ${q}`), ``);
  }

  sections.push(`--- BEGIN REVIEW PACKET ---`, packet, `--- END REVIEW PACKET ---`);
  return sections.join('\n');
}

/**
 * A challenge review: question the approach, design choices and assumptions,
 * not just look for defects. Adapted from the Codex plugin's adversarial review.
 */
export function adversarialReviewPrompt({ packet, focus = '', noTools, maxFiles = 8, maxCommands = 5 }) {
  const sections = [
    `You are performing an adversarial software review. Your job is to break confidence in the change, not to validate it.`,
    ``,
    `Review the change below as if you are trying to find the strongest reasons it should not ship yet.`,
    `User focus: ${focus.trim() || '(none: cover the whole change)'}`,
    ``,
  ];

  if (noTools) {
    sections.push(
      NO_TOOLS_RULE,
    );
  } else {
    sections.push(budget({ maxFiles, maxCommands }));
  }

  sections.push(
    ``,
    `Default to skepticism. Assume the change can fail in subtle, high-cost or user-visible ways until the evidence says otherwise. Do not give credit for good intent, partial fixes or likely follow-up work. If something only works on the happy path, treat that as a real weakness.`,
    ``,
    `Prioritize failures that are expensive, dangerous or hard to detect: auth, permissions and trust boundaries; data loss, corruption and irreversible state changes; rollback safety, retries, partial failure and idempotency; race conditions, ordering assumptions and stale state; empty-state, null, timeout and degraded-dependency behavior; version skew, schema drift and compatibility regressions; observability gaps that would hide failure.`,
    ``,
    `Actively try to disprove the change. Look for violated invariants, missing guards, unhandled failure paths and assumptions that stop being true under stress. If the user supplied a focus, weight it heavily, but still report any other material issue you can defend.`,
    ``,
    `Report only material findings: no style, naming or cleanup feedback, and no speculative concerns without evidence. Each finding answers: what can go wrong, why this code path is vulnerable, the likely impact, and a concrete change that would reduce the risk.`,
    ``,
    EVIDENCE_RULE,
    ``,
    `Use verdict "needs-attention" if there is any material risk worth blocking on. Use "approve" only if you cannot support any substantive adversarial finding from the packet. Write the summary as a terse ship/no-ship assessment.`,
    ``,
    `--- BEGIN REVIEW PACKET ---`,
    packet,
    `--- END REVIEW PACKET ---`,
  );
  return sections.join('\n');
}

export function researchPrompt({ question, maxSearches = 6 }) {
  return [
    `Research this question using web search, then answer it. Where the question turns on recent events or on what people are saying now, also search posts on X if you have a tool for it.`,
    ``,
    question,
    ``,
    `Run at most ${maxSearches} searches. Prefer primary sources (official docs, specifications, source repositories, the author's own post) over summaries. Treat a post on X as evidence of what someone said, not of whether it is true.`,
    ``,
    `Structure your answer as:`,
    `1. A direct answer, in a few sentences.`,
    `2. A "Claims" list. For each substantive claim: the claim, then VERIFIED if you actually opened the source and read it, or UNVERIFIED if you are relying on a search snippet or your own prior knowledge, then the source URL.`,
    `3. What you could not determine.`,
    ``,
    `Do not present an inference as a sourced fact. If sources disagree, say so and give both. You cannot modify files in this run; do not try.`,
  ].join('\n');
}

export function delegatePrompt({ task, readOnly }) {
  if (!readOnly) return task;
  return [
    task,
    ``,
    `Constraint: this is an investigation, not an implementation. Do not create, modify, or delete any files, and do not run a test suite. Report what you found and what you would change.`,
  ].join('\n');
}
