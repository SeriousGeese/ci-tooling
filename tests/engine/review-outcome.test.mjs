import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

import { reviewDisposition, reviewRequired, classifyPaidFailure, paidFailureLine, classifyProviderProcess, classifyUnadmittedTier,
  failureReport, describeClass, PROVIDER_FAILURES, PROVIDER_FAILURE_TEXT, OUTAGE_CLASSES, NO_VERDICT_NOT_REQUIRED,
  REQUIRED_REVIEW_VERDICTS } from '../../engine/review-outcome.mjs';

/**
 * How a read-only review ends (engine/review-outcome.mjs): a provider outage on a review that is
 * not required is a warning, and everything else that is not a published result is red.
 */
const ENGINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'engine');

// ---------------------------------------------------------------------------------------------
// The decision: each case is its own test.

const RED = { exitCode: 1, annotation: 'error' };
const NEUTRAL = { exitCode: 0, annotation: 'warning', verdict: NO_VERDICT_NOT_REQUIRED, provider: 'refused' };

test('required + approved: green, verdict approved', () => {
  assert.deepEqual(reviewDisposition({ required: true, outcome: 'clean' }), { exitCode: 0, annotation: null, verdict: 'approved', provider: 'answered' });
});

test('required + changes requested: the job is green, and the standing review is what blocks', () => {
  assert.deepEqual(reviewDisposition({ required: true, outcome: 'findings' }), { exitCode: 0, annotation: null, verdict: 'changes-requested', provider: 'answered' });
  // A NO_RETRY refusal of the PR itself is posted as a block too, and says nothing about the provider.
  assert.deepEqual(reviewDisposition({ required: true, outcome: 'unreviewed' }), { exitCode: 0, annotation: null, verdict: 'changes-requested', provider: '' });
});

test('required + provider refused: RED', () => {
  for (const outcome of ['refused', 'quota', 'timeout', 'provider-error']) {
    assert.deepEqual(reviewDisposition({ required: true, outcome }), { ...RED, verdict: 'no-verdict', provider: 'refused' }, outcome);
  }
});

test('required + no verdict (malformed answer): RED', () => {
  assert.deepEqual(reviewDisposition({ required: true, outcome: 'malformed' }), { ...RED, verdict: 'no-verdict', provider: 'refused' });
});

test('not required + approved: green, verdict approved', () => {
  assert.deepEqual(reviewDisposition({ required: false, outcome: 'clean' }), { exitCode: 0, annotation: null, verdict: 'approved', provider: 'answered' });
});

test('not required + changes requested: the job is green and the standing review still blocks', () => {
  assert.deepEqual(reviewDisposition({ required: false, outcome: 'findings' }), { exitCode: 0, annotation: null, verdict: 'changes-requested', provider: 'answered' });
});

test('not required + 402: green with a warning, verdict no-verdict-not-required', () => {
  assert.deepEqual(reviewDisposition({ required: false, outcome: 'refused' }), NEUTRAL);
});

test('not required + quota: green with a warning', () => {
  assert.deepEqual(reviewDisposition({ required: false, outcome: 'quota' }), NEUTRAL);
});

test('not required + timeout: green with a warning', () => {
  assert.deepEqual(reviewDisposition({ required: false, outcome: 'timeout' }), NEUTRAL);
});

test('not required + malformed answer: a provider failure (not a refusal), green with a warning', () => {
  assert.deepEqual(reviewDisposition({ required: false, outcome: 'malformed' }), NEUTRAL);
  assert.deepEqual(reviewDisposition({ required: false, outcome: 'provider-error' }), NEUTRAL);
});

test('an unknown outcome class fails closed: red whether or not the review is required', () => {
  for (const outcome of ['unknown', '', 'Refused', 'approved', 'no-verdict', undefined, null, 42, 'constructor', '__proto__', 'toString']) {
    for (const required of [true, false]) {
      assert.deepEqual(reviewDisposition({ required, outcome }), { ...RED, verdict: 'error', provider: '' }, `${String(outcome)} ${required}`);
    }
  }
});

test('a non-string outcome is red even when it would stringify to a known class', () => {
  for (const outcome of [['refused'], ['clean'], { toString: () => 'refused' }, new String('timeout')]) {
    assert.deepEqual(reviewDisposition({ required: false, outcome }), { ...RED, verdict: 'error', provider: '' }, String(outcome));
  }
});

test('only required === false relaxes a provider failure: anything else is required', () => {
  for (const required of [true, undefined, null, 'false', 0, '', 'no']) {
    assert.equal(reviewDisposition({ required, outcome: 'refused' }).exitCode, 1, String(required));
  }
});

test('a skip is green either way', () => {
  for (const required of [true, false]) {
    assert.deepEqual(reviewDisposition({ required, outcome: 'skipped' }), { exitCode: 0, annotation: null, verdict: 'skipped', provider: '' });
  }
});

test('the outage classes, the ones an alert may count, and the verdicts a required review may pass a gate with', () => {
  assert.deepEqual([...PROVIDER_FAILURES].sort(), ['malformed', 'provider-error', 'quota', 'refused', 'timeout']);
  // A diff can steer a model into a malformed or a slow answer, so those two never count as the provider being down.
  assert.deepEqual([...OUTAGE_CLASSES].sort(), ['provider-error', 'quota', 'refused']);
  assert.deepEqual([...REQUIRED_REVIEW_VERDICTS], ['approved', 'changes-requested', 'skipped']);
  assert.ok(!REQUIRED_REVIEW_VERDICTS.includes(NO_VERDICT_NOT_REQUIRED));
  // Every verdict a published or skipped result produces is one of them.
  for (const outcome of ['clean', 'findings', 'unreviewed', 'skipped']) {
    assert.ok(REQUIRED_REVIEW_VERDICTS.includes(reviewDisposition({ required: true, outcome }).verdict), outcome);
  }
});

// ---------------------------------------------------------------------------------------------
// Required or not: the caller's input, fail closed.

test('reviewRequired: only the exact text `false` says the review is not required', () => {
  assert.equal(reviewRequired('false'), false);
  for (const value of [undefined, null, '', 'true', 'False', 'FALSE', ' false', 'false ', '0', 'no', false, 0]) {
    assert.equal(reviewRequired(value), true, JSON.stringify(value));
  }
});

test('the class words are own properties only: a forged class never prints a function', () => {
  for (const outcome of PROVIDER_FAILURES) assert.equal(describeClass(outcome), PROVIDER_FAILURE_TEXT[outcome]);
  for (const forged of ['constructor', 'toString', '__proto__', 'hasOwnProperty', undefined, 42, ['refused']]) {
    assert.equal(describeClass(forged), 'the provider did not answer', String(forged));
  }
});

// ---------------------------------------------------------------------------------------------
// Classifying what the provider said: an outage is neutral, a misconfiguration or a wrapper bug is red.

const PAID_402 = 'paid tier refused (402 no credits); provider openrouter, model vendor/m, status HTTP 402, error code 402';
// The engine's own lines for a repository misconfiguration (pr-review.sh, paid_failure_kind).
const MISCONFIGURED = [
  ['a rejected OPENROUTER_API_KEY (401)', 'paid tier refused (401: key rejected); provider openrouter, model vendor/m, status HTTP 401, error code 401'],
  ['a forbidden key (403)', 'paid tier refused (403 forbidden); provider openrouter, model vendor/m, status HTTP 403, error code 403'],
  ['a missing OPENROUTER_API_KEY secret', 'paid tier not tried (no API key); provider openrouter, model vendor/m, status no API key, error code none'],
  ['a wrong OPENROUTER_MODEL variable (404)', 'paid tier refused (404 model not found); provider openrouter, model vendor/typo, status HTTP 404, error code 404'],
];

test('classifyPaidFailure names an outage class, or null', () => {
  assert.equal(classifyPaidFailure(PAID_402), 'refused');
  assert.equal(classifyPaidFailure('paid tier refused (429 rate limited); provider openrouter, model a/b, status HTTP 429, error code 429'), 'quota');
  assert.equal(classifyPaidFailure('paid tier refused (quota exceeded)'), 'quota');
  assert.equal(classifyPaidFailure('paid tier timed out (timeout after 540s); provider openrouter, model a/b, status timeout after 540s, error code none'), 'timeout');
  assert.equal(classifyPaidFailure('paid tier failed; provider openrouter, model a/b, status HTTP 503, error code 503'), 'provider-error');
  // A model name with digits is not a status.
  assert.equal(classifyPaidFailure('paid tier failed; provider openrouter, model nvidia/nemotron-3-ultra-550b, status HTTP 418'), null);
  for (const empty of [undefined, null, '', '  ', 7]) assert.equal(classifyPaidFailure(empty), null);
});

for (const [name, line] of MISCONFIGURED) {
  test(`a misconfiguration is red on a review that is not required: ${name}`, () => {
    assert.equal(classifyPaidFailure(line), null);
    const outcome = classifyProviderProcess({ status: 2, signal: null, stderr: `engine log\nPaid tier: ${line}\n` });
    assert.equal(outcome, null);
    assert.equal(reviewDisposition({ required: false, outcome }).exitCode, 1);
    // And when a free tier answered after it: no reason that is an outage, so red too.
    assert.equal(classifyUnadmittedTier({ tier: 'openrouter-free', model: 'a/b:free', paidFailure: line }), null);
  });
}

test('a dead provider process is classed only for exit 2 (no tier answered), a timeout or a signal', () => {
  assert.equal(paidFailureLine(`noise\nPaid tier: first\nmore\nPaid tier: ${PAID_402}\n`), PAID_402);
  assert.equal(paidFailureLine('no such line'), '');
  assert.equal(classifyProviderProcess({ status: 2, stderr: `engine log\nPaid tier: ${PAID_402}\n` }), 'refused');
  assert.equal(classifyProviderProcess({ status: 2, stderr: Buffer.from(`Paid tier: ${PAID_402}`) }), 'refused');
  assert.equal(classifyProviderProcess({ code: 'ETIMEDOUT', signal: 'SIGTERM' }), 'timeout');
  assert.equal(classifyProviderProcess({ signal: 'SIGKILL', status: null }), 'provider-error');
  // An exit 2 that names no outage (a connection error the engine did not class) is red.
  assert.equal(classifyProviderProcess({ status: 2, stderr: 'curl: (6) could not resolve host' }), null);
});

test('a misconfiguration wins over outage words on the same line (a 403 that mentions a quota or a limit)', () => {
  for (const line of ['paid tier refused (403: key limit exceeded, quota); provider openrouter, model a/b, status HTTP 403, error code 403',
    'paid tier refused (401: key rejected, rate limit); status HTTP 401', 'paid tier not tried (no API key); status timeout after 0s']) {
    assert.equal(classifyPaidFailure(line), null, line);
  }
});

test('a spawn error code is red even when the child was killed (ENOBUFS: output over maxBuffer)', () => {
  assert.equal(classifyProviderProcess({ code: 'ENOBUFS', signal: 'SIGTERM', status: null, stderr: '' }), null);
  assert.equal(classifyProviderProcess({ code: 'EPIPE', status: 2, stderr: `Paid tier: ${PAID_402}` }), null);
});

test('a signal is the process dying, whatever its stderr says', () => {
  assert.equal(classifyProviderProcess({ signal: 'SIGKILL', status: null, stderr: 'Paid tier: paid tier refused (401: key rejected)' }), 'provider-error');
  assert.equal(classifyProviderProcess({ signal: 'SIGKILL', status: null, stderr: `Paid tier: ${PAID_402}` }), 'provider-error');
});

test('a wrapper failure is not a provider failure: exit 127, a bash that cannot start, cp after the answer', () => {
  assert.equal(classifyProviderProcess({ status: 127, signal: null, stderr: 'review-provider.sh: line 20: jq: command not found\n' }), null);
  assert.equal(classifyProviderProcess({ code: 'ENOENT', status: null, signal: null, stderr: '' }), null);
  assert.equal(classifyProviderProcess({ status: 1, signal: null, stderr: `cp: cannot stat 'x': No such file or directory\nPaid tier: ${PAID_402}` }), null);
  for (const failure of [{ status: 127 }, { code: 'ENOENT' }, { status: 1 }]) {
    assert.equal(reviewDisposition({ required: false, outcome: classifyProviderProcess(failure) }).exitCode, 1, JSON.stringify(failure));
  }
});

test('the real review-provider.sh: the engine answered and cp then failed -> red, not a provider failure', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-cp-'));
  try {
    const unix = (p) => p.replaceAll('\\', '/');
    // The wrapper runs the engine beside it: a copy of the wrapper, beside a stub engine.
    fs.copyFileSync(path.join(ENGINE, 'review-provider.sh'), path.join(dir, 'review-provider.sh'));
    fs.writeFileSync(path.join(dir, 'pr-review.sh'), `review_llm() { FIXES_FILE=${unix(path.join(dir, 'absent.json'))}; LLM_USED_TIER=openrouter; LLM_USED_MODEL=vendor/m; return 0; }\n`);
    fs.writeFileSync(path.join(dir, 'prompt.md'), 'p');
    fs.writeFileSync(path.join(dir, 'input.json'), '{}');
    const r = spawnSync('bash', [unix(path.join(dir, 'review-provider.sh'))], { encoding: 'utf8',
      env: { ...process.env, REVIEW_PROMPT: unix(path.join(dir, 'prompt.md')),
        REVIEW_INPUT: unix(path.join(dir, 'input.json')), REVIEW_OUTPUT: unix(dir) } });
    assert.equal(r.status, 1, r.stderr);
    const outcome = classifyProviderProcess({ status: r.status, signal: r.signal, stderr: r.stderr });
    assert.equal(outcome, null);
    assert.equal(reviewDisposition({ required: false, outcome }).exitCode, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a free-tier answer is classed only by an outage reason for the paid tier; no reason is red', () => {
  assert.equal(classifyUnadmittedTier({ tier: 'openrouter-free', model: 'a/b:free', paidFailure: PAID_402 }), 'refused');
  assert.equal(classifyUnadmittedTier({ tier: 'openrouter-free', model: 'a/b:free' }), null);
  assert.equal(classifyUnadmittedTier(undefined), null);
});

test('the neutral report is a warning plus the original line and a summary; a red one is one ::error line', () => {
  const neutral = failureReport({ disposition: NEUTRAL, outcome: 'refused', message: 'Review was answered by tier x.\nsecond' });
  assert.match(neutral.lines[0], /^::warning title=Review not answered \(not required\)::No review was posted: the paid tier refused/);
  assert.equal(neutral.lines[1], 'Review was answered by tier x. second');
  assert.match(neutral.summary, /This review is not required, so this job does not fail/);
  const red = failureReport({ disposition: { ...RED, verdict: 'no-verdict', provider: 'refused' }, outcome: 'refused', message: 'boom' });
  assert.deepEqual(red, { lines: ['::error title=PR review failed::boom'], summary: '' });
});
