/**
 * What a read-only review ends as: its exit code, its annotation and the outputs a consumer's
 * gate and alert jobs read. Used by engine/review-read-only.mjs; pure, no I/O.
 *
 * WHY. A provider outage is not a statement about the pull request. When every review job goes
 * red because the paid tier is out of credits, a red X stops meaning anything, so an outage on a
 * review the consumer does not REQUIRE ends green with a warning. Everything else keeps failing.
 *
 * THE RULE (reviewDisposition):
 *   - A PUBLISHED result (clean, findings, a NO_RETRY refusal of the PR itself) or a skip exits 0.
 *     A blocking review blocks through whatever reads the standing review, not through this exit.
 *   - An OUTAGE of the provider (PROVIDER_FAILURES: a 402 refusal, a 429 or quota, a 5xx, a provider
 *     process killed after it started, a timeout, an answer that is not a review at all) on a review
 *     that is NOT required exits 0 with a warning annotation, and the `verdict` output says
 *     `no-verdict-not-required`. Nothing is posted.
 *   - The same failure on a REQUIRED review exits 1. `required` is `false` only when the caller
 *     said exactly that; anything else counts as required (fail closed).
 *   - Anything else exits 1 whatever the caller says. That includes a MISCONFIGURATION (no API key,
 *     a rejected key 401/403, a wrong model 404, a free model as the paid one), a failure of the
 *     provider WRAPPER (exit 127, a bash that cannot start, `cp` failing after the engine answered),
 *     a paid answer whose findings cannot be published, a GitHub or git error, and an outcome class
 *     this file does not know. None of those is an outage, and some say something about the PR.
 */

/** The provider OUTAGE classes. Every one is "the provider could not answer", never a verdict. */
export const PROVIDER_FAILURES = Object.freeze(['refused', 'quota', 'timeout', 'provider-error', 'malformed']);

/** What each class means, in words an alert and an annotation may carry (never provider text). */
export const PROVIDER_FAILURE_TEXT = Object.freeze({
  refused: 'the paid tier refused the request (HTTP 402: the account is out of credits)',
  quota: 'the paid tier is rate limited or over quota (HTTP 429)',
  timeout: 'the provider did not answer within the time budget',
  'provider-error': 'the provider failed (a 5xx, or the provider process was killed)',
  malformed: 'the provider answered with something that is not a review',
});

/**
 * The classes that say the provider itself is down. `malformed` and `timeout` are neutral for the
 * pull request's own check, but a diff can steer a model into a malformed or a slow answer, so a
 * consumer's outage alert should count only these.
 */
export const OUTAGE_CLASSES = Object.freeze(['refused', 'quota', 'provider-error']);

/**
 * The words for a class, OWN properties only: the class can reach a consumer as a job output, and
 * a plain lookup of `constructor` or `toString` would put a function's source in an issue body.
 * @param {unknown} outcome
 */
export function describeClass(outcome) {
  return typeof outcome === 'string' && Object.hasOwn(PROVIDER_FAILURE_TEXT, outcome)
    ? PROVIDER_FAILURE_TEXT[/** @type {keyof typeof PROVIDER_FAILURE_TEXT} */ (outcome)] : 'the provider did not answer';
}

/** A published result or a skip: { verdict, provider }. `provider` is `answered` only for a paid-tier answer. */
const PUBLISHED = Object.freeze({
  clean: { verdict: 'approved', provider: 'answered' },
  findings: { verdict: 'changes-requested', provider: 'answered' },
  // A NO_RETRY refusal of the PR itself (too large, an untracked binary): posted as a block, and it
  // says nothing about the provider, which may never have been asked.
  unreviewed: { verdict: 'changes-requested', provider: '' },
  skipped: { verdict: 'skipped', provider: '' },
});

/** The `verdict` a not-required review that got no answer carries. A gate must refuse it on a required review. */
export const NO_VERDICT_NOT_REQUIRED = 'no-verdict-not-required';

/** The only `verdict` outputs a REQUIRED review may pass a gate with. */
export const REQUIRED_REVIEW_VERDICTS = Object.freeze(['approved', 'changes-requested', 'skipped']);

/**
 * Whether the caller requires the review, from the action's `required` input. Fail closed: only
 * the exact text `false` relaxes anything; a missing, empty or misspelt value is required.
 * @param {unknown} value
 */
export function reviewRequired(value) {
  return value !== 'false';
}

/**
 * The OUTAGE class of the engine's one line on why the paid tier did not answer (LLM_PAID_FAILURE,
 * e.g. "paid tier refused (402 no credits); provider openrouter, model m, status HTTP 402, error
 * code 402"), or null. Null covers every misconfiguration the engine names ("not tried (no API
 * key)", "refused (401: key rejected)", 403, "refused (404 model not found)") and any line this
 * file does not recognise: those are red.
 * @param {unknown} text
 * @returns {string | null}
 */
export function classifyPaidFailure(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  if (/\b40[134]\b|no API key|key rejected|model not found|not tried/i.test(text)) return null;
  if (/\b402\b|no credits|insufficient (?:credits|funds)|payment required/i.test(text)) return 'refused';
  if (/\b429\b|quota|rate[- ]?limit/i.test(text)) return 'quota';
  if (/timed out|timeout/i.test(text)) return 'timeout';
  if (/\b(?:HTTP|status|code)\s*5\d\d\b/i.test(text)) return 'provider-error';
  return null;
}

/** The last "Paid tier: ..." line review-provider.sh writes to stderr when no tier answered, or ''. */
export function paidFailureLine(stderr) {
  const lines = String(stderr ?? '').split(/\r?\n/).filter((line) => line.startsWith('Paid tier: '));
  return lines.length ? lines[lines.length - 1].slice('Paid tier: '.length) : '';
}

/** review-provider.sh's exit when review_llm itself failed (no tier answered); any other exit is the wrapper's. */
export const PROVIDER_NO_ANSWER_EXIT = 2;

/**
 * The OUTAGE class of a provider process that failed (engine/review-provider.sh run by
 * execFileSync), or null (red).
 *   ETIMEDOUT                       timeout (execFileSync killed it at the budget)
 *   killed by a signal              provider-error (it started and died)
 *   exit 2 (review_llm failed)      the class of its last "Paid tier:" line, or null
 *   anything else                   null: a wrapper failure (exit 127, ENOENT, `cp` after the answer)
 * @param {{ code?: string, signal?: string | null, status?: number | null, stderr?: unknown }} failure
 * @returns {string | null}
 */
export function classifyProviderProcess(failure) {
  if (failure?.code === 'ETIMEDOUT') return 'timeout';
  if (failure?.code) return null;
  if (failure?.signal) return 'provider-error';
  if (failure?.status !== PROVIDER_NO_ANSWER_EXIT) return null;
  return classifyPaidFailure(paidFailureLine(failure?.stderr));
}

/**
 * The OUTAGE class of a review answered by a tier that may not issue a verdict, from the engine's
 * reason the paid tier did not answer, or null (red: no reason, or a misconfiguration).
 * @param {{ tier?: string, model?: string, paidFailure?: unknown } | null | undefined} model
 * @returns {string | null}
 */
export function classifyUnadmittedTier(model) {
  return classifyPaidFailure(model?.paidFailure);
}

/**
 * THE DECISION.
 *   required  reviewRequired(...) of the caller: `false` is the only value that relaxes anything
 *   outcome   clean | findings | unreviewed | skipped (published or skipped), one of
 *             PROVIDER_FAILURES, or anything else, including a non-string (an unknown class: red)
 * Returns { exitCode, annotation: 'warning' | 'error' | null, verdict, provider }:
 *   verdict   approved | changes-requested | skipped | no-verdict-not-required | no-verdict | error
 *   provider  answered | refused | ''
 * @param {{ required: unknown, outcome: unknown }} input
 */
export function reviewDisposition({ required, outcome }) {
  if (typeof outcome === 'string' && Object.hasOwn(PUBLISHED, outcome)) {
    return { exitCode: 0, annotation: null, ...PUBLISHED[/** @type {keyof typeof PUBLISHED} */ (outcome)] };
  }
  if (typeof outcome === 'string' && PROVIDER_FAILURES.includes(outcome)) {
    if (required === false) return { exitCode: 0, annotation: 'warning', verdict: NO_VERDICT_NOT_REQUIRED, provider: 'refused' };
    return { exitCode: 1, annotation: 'error', verdict: 'no-verdict', provider: 'refused' };
  }
  return { exitCode: 1, annotation: 'error', verdict: 'error', provider: '' };
}

/** The workflow-command lines for a failed review, and the summary for a neutral one. */
export function failureReport({ disposition, outcome, message }) {
  const oneLine = String(message ?? '').replace(/[\r\n]+/g, ' ').slice(0, 1500);
  if (disposition.annotation === 'warning') {
    const what = describeClass(outcome);
    const text = `No review was posted: ${what}. This review is not required, so this job does not fail; ` +
      'a review that already requests changes still stands. Re-run this job once the provider answers to get a review.';
    return { lines: [`::warning title=Review not answered (not required)::${text}`, oneLine], summary: `### Review not answered (not required)\n\n${text}\n` };
  }
  return { lines: [`::error title=PR review failed::${oneLine}`], summary: '' };
}
