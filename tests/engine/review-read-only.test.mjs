import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeFindings, renderReviewBody, parseMarker, reviewMarker, hunkHash, reviewEvent, inlineComments, markerReviews,
  shouldSkip, staleRequests, previousFindings, boundBody, BODY_LIMIT, BODY_SHORTENED, FINDINGS_SCHEMA, runReview, hunkSegments,
  findingRefusals, recoverReplacementAnchor, recoverLooseAnchor, dropUnlocatableFindings, keepUnrefused, generatedReviewPath, reviewModeRefusal, paidTier, unadmittedTierReason, NO_RETRY,
  buildReviewInput, blobScanner, changesSincePreviousReview, previousReviewedHead, SINCE_REASONS, MAX_CHANGED_RANGES, githubApi,
  reviewSnapshot, finishJob, mayHoldFindings, textMayHoldFindings, completeAnswer, answerTextMayHoldFindings, rawAnswerText } from '../../engine/review-read-only.mjs';
import { classifyUnadmittedTier } from '../../engine/review-outcome.mjs';

/**
 * The read-only review's decision logic, ported with the driver: what is sent to the model, how a
 * finding is located, what is posted, what is skipped, and how a failure ends. The split into a
 * review half and a post half has its own suite (review-read-only-split.test.mjs); here runReview
 * runs both halves in one process, through the same serialised result document.
 */
// Many cases build a git repository and clone it, several times over; on a loaded machine that takes seconds each.
vi.setConfig({ testTimeout: 120_000 });

const ENGINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'engine');

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const HASH = hunkHash('diff --git a/x b/x\n+1\n');
const BOT = { login: 'github-actions[bot]' };
const blocking = { path: 'src/server/sanitize.ts', line: 12, side: 'head', rule: 'sanitize/leak', anchor: 'hp', description: 'Another tenant can read it.',
  action: 'Drop it.', severity: 'blocking' };
const minor = { path: 'src/lib/x.ts', line: 3, rule: 'x/naming', anchor: 'foo', description: 'Name.', action: 'Rename.', severity: 'minor' };

test('normalizeFindings derives required from the severity and refuses model authority', () => {
  const findings = normalizeFindings({ summary: 'ok', fixes: [blocking, minor] });
  assert.deepEqual(findings.map(f => [f.required, f.side]), [[true, 'head'], [false, 'head']]);
  assert.throws(() => normalizeFindings({ summary: 'ok', fixes: [{ ...minor, severity: 'major' }] }), /Invalid severity/);
  assert.throws(() => normalizeFindings({ summary: 'ok', fixes: [{ ...minor, status: 'dismissed' }] }), /resolution authority/);
  assert.throws(() => normalizeFindings({ summary: 'ok', fixes: [{ ...minor, path: '../etc' }] }), /Unsafe finding path/);
});

test('the review body carries the marker first, the run link last, and the optional findings as JSON', () => {
  const findings = normalizeFindings({ summary: 'Looked.', fixes: [blocking, minor] });
  const body = renderReviewBody({ hunkHash: HASH, headSha: HEAD, summary: 'Looked.', findings, reviewedFiles: [{ path: 'a', mode: 'hunks' }],
    model: { tier: 'openrouter', model: 'vendor/m' }, runUrl: 'https://github.com/o/r/actions/runs/1/attempts/1' });
  assert.ok(body.startsWith(reviewMarker({ hunkHash: HASH, outcome: 'findings' })));
  assert.deepEqual(parseMarker(body), { hunkHash: HASH, outcome: 'findings' });
  assert.ok(body.trimEnd().endsWith('[Review run](https://github.com/o/r/actions/runs/1/attempts/1)'));
  const json = JSON.parse(/** @type {RegExpExecArray} */ (/```json\n([\s\S]*?)\n```/.exec(body))[1]);
  assert.equal(json.schema, FINDINGS_SCHEMA);
  assert.deepEqual(json.findings.map(f => f.path), ['src/lib/x.ts']);
  assert.match(body, /Not every changed file was reviewed in full/);
  assert.equal(reviewEvent(findings), 'REQUEST_CHANGES');
  assert.equal(reviewEvent(findings.filter(f => !f.required)), 'COMMENT');
  const clean = renderReviewBody({ hunkHash: HASH, headSha: HEAD, summary: 'Fine.', findings: [], runUrl: 'u' });
  assert.equal(/** @type {{ outcome: string }} */ (parseMarker(clean)).outcome, 'clean');
  assert.match(clean, /No defect found/);
  const unreviewed = renderReviewBody({ hunkHash: HASH, headSha: HEAD, error: `too big; ${NO_RETRY}`, runUrl: 'u' });
  assert.equal(/** @type {{ outcome: string }} */ (parseMarker(unreviewed)).outcome, 'unreviewed');
  assert.match(unreviewed, /maintainer reviews it by hand/);
});

test('reviewer text cannot mention, link or escape the body; inline comments cite the blocking findings only', () => {
  const findings = normalizeFindings({ summary: 'see @example-user #12 https://x.y', fixes: [{ ...blocking, description: 'bad `code` *here*' }, minor] });
  const body = renderReviewBody({ hunkHash: HASH, headSha: HEAD, summary: 'see @example-user #12 https://x.y', findings, runUrl: 'u' });
  assert.ok(!body.includes('@example-user') && !body.includes('#12 '));
  // The scheme separator is split, so nothing in the reviewer's text autolinks.
  assert.ok(!body.includes('://') && body.includes(':\u200b//'));
  assert.ok(body.includes('bad \\`code\\` \\*here\\*'));
  const comments = inlineComments(findings);
  assert.equal(comments.length, 1);
  assert.deepEqual([comments[0].path, comments[0].line, comments[0].side], ['src/server/sanitize.ts', 12, 'RIGHT']);
  assert.equal(inlineComments(normalizeFindings({ summary: '', fixes: [{ ...blocking, side: 'base' }] }))[0].side, 'LEFT');
});

test('boundBody keeps the marker and the last line when it shortens', () => {
  const long = `${reviewMarker({ hunkHash: HASH, outcome: 'clean' })}\n${'x'.repeat(BODY_LIMIT)}\n[Review run](u)`;
  const bounded = boundBody(long);
  assert.ok(Buffer.byteLength(bounded) <= BODY_LIMIT);
  assert.deepEqual(parseMarker(bounded), { hunkHash: HASH, outcome: 'clean' });
  assert.ok(bounded.includes(BODY_SHORTENED) && bounded.trimEnd().endsWith('[Review run](u)'));
});

test('markerReviews, shouldSkip, staleRequests and previousFindings read the bot reviews and nothing else', () => {
  const mine = (id, state, outcome, hash = HASH, extra = '') => ({ id, state, user: BOT, commit_id: HEAD,
    body: `${reviewMarker({ hunkHash: hash, outcome, baseSha: BASE })}\n${extra}` });
  const at = (hunkHash, over = {}) => ({ hunkHash, headSha: HEAD, baseSha: BASE, ...over });
  const reviews = [mine(3, 'CHANGES_REQUESTED', 'findings', 'c'.repeat(64)), { id: 4, state: 'APPROVED', user: { login: 'example-user' }, body: 'lgtm' },
    mine(2, 'DISMISSED', 'findings'), { id: 5, state: 'COMMENTED', user: BOT, body: 'not a marker review' }];
  const marked = markerReviews(reviews);
  assert.deepEqual(marked.map(r => r.id), [2, 3]);
  assert.equal(shouldSkip(marked, at('c'.repeat(64))), true, 'the newest marker review read these hunks of this head against this base, and stands');
  assert.equal(shouldSkip(marked, at(HASH)), false, 'different hunks');
  assert.equal(shouldSkip(marked, at('c'.repeat(64), { headSha: 'f'.repeat(40) })), false, 'the same hunks on another head');
  assert.equal(shouldSkip(marked, at('c'.repeat(64), { baseSha: 'f'.repeat(40) })), false, 'the same hunks against another base');
  assert.equal(shouldSkip(markerReviews([mine(9, 'DISMISSED', 'findings')]), at(HASH)), false, 'a dismissed review re-opens the question');
  assert.equal(shouldSkip([], at(HASH)), false);
  // Review 3 is recorded against HEAD: it is stale only for a run whose head is another commit.
  assert.deepEqual(staleRequests(marked, 7, 'f'.repeat(40)).map(r => r.id), [3]);
  assert.deepEqual(staleRequests(marked, 7, HEAD), []);
  assert.deepEqual(staleRequests(marked, 3, 'f'.repeat(40)), []);
  const withJson = markerReviews([mine(8, 'COMMENTED', 'clean', HASH, '```json\n' + JSON.stringify({ schema: FINDINGS_SCHEMA, findings: [
    { path: 'src/lib/x.ts', rule: 'x/naming', anchor: 'foo', rationale: 'Name.', action: 'Rename.' }, { path: '../bad', rule: 'r' }] }) + '\n```')]);
  assert.deepEqual(previousFindings(withJson).map(f => [f.id, f.path, f.rule]), [['P-1', 'src/lib/x.ts', 'x/naming']]);
  assert.deepEqual(previousFindings(marked), []);
});

/**
 * @typedef {import('../../engine/review-read-only.mjs').ReviewResult} ReviewResult
 * @param {{ reviews?: object[], result?: ReviewResult | ((arg: { context: object, shouldReview: (hash: string) => boolean }) => ReviewResult),
 *   head?: string, draft?: boolean, state?: string, postStatus?: number }} [options]
 */
function harness({ reviews = [], result, head = HEAD, draft = false, state = 'open', postStatus } = {}) {
  const calls = [];
  const pr = () => ({ number: 42, state, draft, head: { sha: head, ref: 'feat/x' }, base: { sha: BASE, ref: 'main', repo: { full_name: 'o/r' } }, user: { login: 'dev' } });
  const api = async (endpoint, method = 'GET', body) => {
    calls.push({ endpoint, method, body });
    if (endpoint === 'repos/o/r/pulls/42') return pr();
    if (endpoint.startsWith('repos/o/r/pulls/42/reviews?')) return reviews;
    if (endpoint === 'repos/o/r/pulls/42/reviews' && method === 'POST') {
      if (postStatus && body.comments.length > 0) throw Object.assign(new Error('HTTP 422'), { status: postStatus });
      return { id: 99 };
    }
    if (/\/dismissals$/.test(endpoint)) return {};
    const one = /^repos\/o\/r\/pulls\/42\/reviews\/(\d+)$/.exec(endpoint);
    if (one && method === 'GET') {
      const listed = reviews.find(review => /** @type {{ id: number }} */ (review).id === Number(one[1]));
      if (listed) return listed;
      // Review 99 is the one this run posted: GitHub returns it as it was accepted.
      const sent = calls.filter(call => call.method === 'POST' && call.endpoint === 'repos/o/r/pulls/42/reviews').at(-1);
      return { id: 99, state: sent.body.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED', user: BOT, body: sent.body.body, commit_id: sent.body.commit_id };
    }
    throw new Error(`unexpected ${method} ${endpoint}`);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-test-'));
  const env = { GITHUB_REPOSITORY: 'o/r', REVIEW_PR_NUMBER: '42', GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1', GITHUB_OUTPUT: path.join(dir, 'out') };
  const logs = [];
  const review = async (context, _livePr, _env, { shouldReview }) => {
    if (typeof result === 'function') return result({ context, shouldReview });
    const answer = /** @type {ReviewResult} */ (result);
    if (!shouldReview(/** @type {string} */ (answer.hunkHash))) return { skipped: true, hunkHash: answer.hunkHash };
    return answer;
  };
  return { calls, env, logs, run: () => runReview({ env, api, review, log: m => logs.push(m) }), output: () => fs.readFileSync(env.GITHUB_OUTPUT, 'utf8') };
}

const model = { tier: 'openrouter', model: 'vendor/m' };

test('a clean review is a COMMENT and dismisses the stale block; findings are a REQUEST_CHANGES with inline comments', async () => {
  const stale = { id: 3, state: 'CHANGES_REQUESTED', user: BOT, commit_id: 'e'.repeat(40), body: reviewMarker({ hunkHash: 'c'.repeat(64), outcome: 'findings' }) };
  const clean = harness({ reviews: [stale], result: { response: { summary: 'Fine.', fixes: [] }, model, reviewedFiles: [], hunkHash: HASH } });
  const outcome = await clean.run();
  assert.deepEqual(outcome, { outcome: 'clean', skipped: false, reviewId: 99 });
  const posted = clean.calls.find(c => c.method === 'POST');
  assert.equal(posted.body.event, 'COMMENT');
  assert.equal(posted.body.commit_id, HEAD);
  assert.deepEqual(posted.body.comments, []);
  const dismissal = clean.calls.find(c => c.method === 'PUT');
  assert.equal(dismissal.endpoint, 'repos/o/r/pulls/42/reviews/3/dismissals');
  assert.ok(clean.calls.indexOf(posted) < clean.calls.indexOf(dismissal), 'the new review is posted before the stale block goes');
  assert.match(clean.output(), /outcome=clean\nskipped=false/);

  const found = harness({ result: { response: { summary: 'Leak.', fixes: [blocking, minor] }, model, reviewedFiles: [], hunkHash: HASH } });
  assert.equal((await found.run()).outcome, 'findings');
  const post = found.calls.find(c => c.method === 'POST');
  assert.equal(post.body.event, 'REQUEST_CHANGES');
  assert.equal(post.body.comments.length, 1);
  assert.ok(post.body.body.includes('```json'));
});

test('the same hunks are not reviewed twice; a moved head posts nothing; a draft posts nothing', async () => {
  const prior = { id: 3, state: 'COMMENTED', user: BOT, commit_id: HEAD, body: reviewMarker({ hunkHash: HASH, outcome: 'clean', baseSha: BASE }) };
  const same = harness({ reviews: [prior], result: { response: { summary: 'x', fixes: [] }, model, hunkHash: HASH } });
  assert.deepEqual(await same.run(), { outcome: 'skipped', skipped: true, reviewId: 3 });
  assert.ok(!same.calls.some(c => c.method === 'POST'));
  assert.match(same.logs.join('\n'), /already read hunks/);

  let reads = 0;
  const moved = harness({ result: () => ({ response: { summary: 'x', fixes: [] }, model, hunkHash: HASH }) });
  const api = moved.calls; // the harness's api is closed over; emulate the head moving by swapping the PR read
  const movingApi = async (endpoint, method = 'GET', body) => {
    if (endpoint === 'repos/o/r/pulls/42') { reads += 1; return { number: 42, state: 'open', draft: false, head: { sha: reads > 1 ? 'd'.repeat(40) : HEAD, ref: 'f' }, base: { sha: BASE, ref: 'main', repo: { full_name: 'o/r' } }, user: { login: 'dev' } }; }
    if (endpoint.startsWith('repos/o/r/pulls/42/reviews?')) return [];
    throw new Error(`unexpected ${method} ${endpoint} ${JSON.stringify(body)}`);
  };
  const outcome = await runReview({ env: moved.env, api: movingApi, review: async () => ({ response: { summary: 'x', fixes: [] }, model, hunkHash: HASH }), log: () => {} });
  assert.equal(outcome.outcome, 'skipped');
  assert.equal(api.length, 0);

  const draft = harness({ draft: true, result: { response: { summary: 'x', fixes: [] }, model, hunkHash: HASH } });
  assert.equal((await draft.run()).skipped, true);
});

test('a reviewer failure posts nothing and throws; a NO_RETRY refusal posts a block; an unpaid tier is a failure', async () => {
  const outage = harness({ result: () => { throw Object.assign(new Error('boom'), { status: 2 }); } });
  await assert.rejects(outage.run(), /Review provider\/snapshot failed/);
  assert.ok(!outage.calls.some(c => c.method === 'POST'));

  const refused = harness({ result: () => { throw new Error(`"big.bin" holds 9 MB of binary data, but it is not tracked; ${NO_RETRY}`); } });
  assert.equal((await refused.run()).outcome, 'unreviewed');
  const post = refused.calls.find(c => c.method === 'POST');
  assert.equal(post.body.event, 'REQUEST_CHANGES');
  assert.equal(/** @type {{ outcome: string }} */ (parseMarker(post.body.body)).outcome, 'unreviewed');

  const free = harness({ result: { response: { summary: 'x', fixes: [] }, model: { tier: 'openrouter', model: 'vendor/m:free' }, hunkHash: HASH } });
  await assert.rejects(free.run(), /may not issue a verdict/);

  // the engine's reason the paid tier did not answer reaches the job's failure.
  const credits = harness({ result: { response: { summary: 'x', fixes: [] }, hunkHash: HASH,
    model: { tier: 'openrouter-free', model: 'vendor/m:free', paidFailure: 'paid tier refused (402 no credits); provider openrouter, model vendor/m, status HTTP 402, error code 402' } } });
  await assert.rejects(credits.run(), /may not issue a verdict\. Why the paid tier did not answer: paid tier refused \(402 no credits\); provider openrouter, model vendor\/m, status HTTP 402, error code 402\./);
});

test('the unpaid-tier failure names why the paid tier did not answer, and reads apart for a refusal and a timeout', () => {
  const free = { tier: 'openrouter-free', model: 'vendor/m:free' };
  assert.doesNotMatch(unadmittedTierReason(free), /Why the paid tier/);
  assert.match(unadmittedTierReason({ ...free, paidFailure: 'paid tier refused (402 no credits); provider openrouter, model a/b, status HTTP 402, error code 402' }),
    /Why the paid tier did not answer: paid tier refused \(402 no credits\)/);
  assert.match(unadmittedTierReason({ ...free, paidFailure: 'paid tier timed out (timeout after 540s); provider openrouter, model a/b, status timeout after 540s, error code none' }),
    /Why the paid tier did not answer: paid tier timed out \(timeout after 540s\)/);
  // One line, bounded, whatever the engine wrote.
  const long = unadmittedTierReason({ ...free, paidFailure: `x\ny${'z'.repeat(500)}` });
  assert.doesNotMatch(long, /\n/);
  assert.ok(long.length < 700);
  assert.doesNotMatch(unadmittedTierReason({ ...free, paidFailure: '   ' }), /Why the paid tier/);
});

test('review-provider.sh passes the paid-tier reason on: in model.json after a fallback, last on stderr when no tier answers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-paid-'));
  const posix = p => p.replaceAll('\\', '/');
  const engine = path.join(dir, 'pr-review.sh');
  fs.copyFileSync(path.join(ENGINE, 'review-provider.sh'), path.join(dir, 'review-provider.sh'));
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  for (const f of ['prompt', 'input']) fs.writeFileSync(path.join(dir, f), 'x');
  fs.writeFileSync(path.join(dir, 'fixes.json'), '{"summary":"s","fixes":[]}');
  fs.writeFileSync(path.join(dir, 'raw.json'), '{"choices":[{"message":{"content":"{\\"summary\\":\\"s\\",\\"fixes\\":[]}"}}]}');
  fs.writeFileSync(engine, `FIXES_FILE="${posix(path.join(dir, 'fixes.json'))}"
RESPONSE_FILE="\${STUB_RESPONSE_FILE:-${posix(path.join(dir, 'raw.json'))}}"
review_llm() {
  LLM_PAID_FAILURE='paid tier refused (402 no credits); provider openrouter, model a/b, status HTTP 402, error code 402'
  if [ "\${STUB_ANSWER:-}" = 1 ]; then LLM_USED_TIER=openrouter-free; LLM_USED_MODEL='a/b:free'; return 0; fi
  return 1
}
`);
  const run = (answer, extra = {}) => spawnSync('bash', [posix(path.join(dir, 'review-provider.sh'))], {
    encoding: 'utf8',
    env: { ...process.env, STUB_ANSWER: answer, REVIEW_PROMPT: posix(path.join(dir, 'prompt')),
      REVIEW_INPUT: posix(path.join(dir, 'input')), REVIEW_OUTPUT: posix(out), ...extra },
  });
  try {
    const failed = run('0');
    assert.equal(failed.status, 2);
    assert.equal(failed.stderr.trim().split('\n').at(-1),
      'Paid tier: paid tier refused (402 no credits); provider openrouter, model a/b, status HTTP 402, error code 402');
    const fellBack = run('1');
    assert.equal(fellBack.status, 0, fellBack.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'model.json'), 'utf8')), {
      tier: 'openrouter-free', model: 'a/b:free',
      paidFailure: 'paid tier refused (402 no credits); provider openrouter, model a/b, status HTTP 402, error code 402',
    });
    // the raw answer is copied out beside the extracted one, and an engine that no
    // longer keeps it fails the wrapper (not exit 2: the caller reads that as red, never an outage).
    assert.equal(fs.readFileSync(path.join(out, 'raw-response.json'), 'utf8'), fs.readFileSync(path.join(dir, 'raw.json'), 'utf8'));
    const noRaw = run('1', { STUB_RESPONSE_FILE: posix(path.join(dir, 'missing.json')) });
    assert.notEqual(noRaw.status, 0);
    assert.notEqual(noRaw.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inline comments GitHub refuses with 422 are folded into the body', async () => {
  const h = harness({ postStatus: 422, result: { response: { summary: 'Leak.', fixes: [blocking] }, model, reviewedFiles: [], hunkHash: HASH } });
  assert.equal((await h.run()).outcome, 'findings');
  const posts = h.calls.filter(c => c.method === 'POST');
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1].body.comments, []);
  assert.equal(posts[1].body.event, 'REQUEST_CHANGES');
});

test('the retained review-input helpers still behave', () => {
  assert.deepEqual(hunkSegments('@@ -1,2 +1,3 @@\n a\n+b\n c\n', 'head'), [{ startLine: 1, content: 'a\nb\nc' }]);
  const files = { 'src/x.ts': { side: 'head', content: 'const a = 1;\nconst b = 2;\n' } };
  assert.deepEqual(findingRefusals({ fixes: [{ ...minor, path: 'src/x.ts', anchor: 'const b', line: 2 }] }, files), []);
  assert.equal(findingRefusals({ fixes: [{ ...minor, path: 'src/x.ts', anchor: 'nope' }] }, files)[0].kind, 'anchor_not_found');
  assert.equal(findingRefusals({ fixes: [{ ...minor, path: 'src/x.ts', anchor: 'const', line: 50 }] }, files)[0].kind, 'ambiguous_anchor');
  const kept = keepUnrefused({ fixes: [blocking, minor] }, { summary: 's', fixes: [{ ...minor, anchor: 'fixed' }] }, [{ index: 1 }]);
  assert.deepEqual(kept.fixes.map(f => f.rule), ['sanitize/leak', 'x/naming']);
  // A series rule names the earlier file; a look-alike name never qualifies.
  const series = [{ pattern: /^db\/meta\/(\d{4})_snapshot\.json$/, predecessor: match => `db/meta/${String(Number(match[1]) - 1).padStart(4, '0')}_snapshot.json` }];
  assert.deepEqual(generatedReviewPath('db/meta/0042_snapshot.json', series), { predecessor: 'db/meta/0041_snapshot.json' });
  assert.equal(generatedReviewPath('db/meta/0042_snapshot.json.ts', series), null);
  assert.deepEqual(generatedReviewPath('package-lock.json'), { predecessor: null });
  assert.equal(generatedReviewPath('sub/package-lock.json'), null);
  assert.equal(reviewModeRefusal({ path: 'a.png', mode: 'binary', bytes: 10 }, new Set(['png'])), null);
  assert.match(/** @type {string} */ (reviewModeRefusal({ path: 'a.exe', mode: 'binary', bytes: 10 }, new Set())), /not an inert asset type/);
  assert.equal(paidTier({ tier: 'openrouter', model: 'x/y' }), true);
  assert.equal(paidTier({ tier: 'openrouter', model: 'x/free/y' }), false);
});

test('an anchor whose non-ASCII character came back as U+FFFD is located by the reviewed bytes', () => {
  const R = String.fromCharCode(0xfffd);
  const DASH = String.fromCharCode(0x2014);
  const line = `intro: \`Click the button below to accept ${DASH} this invitation expires in 7 days.\`,`;
  const files = { 'src/app/actions/campaigns.ts': { side: 'head', content: `const a = 1;\n${line}\nconst b = 2;\n` } };
  const mangled = { ...minor, path: 'src/app/actions/campaigns.ts', anchor: `accept ${R}${R}${R} this invitation expires`, line: 9 };
  assert.deepEqual(findingRefusals({ fixes: [mangled] }, files), [], 'located, not refused');
  assert.equal(mangled.anchor, `accept ${DASH} this invitation expires`, 'the anchor becomes the exact reviewed text');
  assert.equal(mangled.line, 2, 'and its line comes from those bytes');

  // The rest of the anchor still has to match exactly: a wrong word is refused as before.
  const wrong = { ...minor, path: 'src/app/actions/campaigns.ts', anchor: `decline ${R}${R}${R} this invitation` };
  assert.equal(findingRefusals({ fixes: [wrong] }, files)[0].kind, 'anchor_not_found');
  // A run stands for non-ASCII only, so it never swallows plain text.
  assert.equal(recoverReplacementAnchor(`accept ${R} this`, [{ content: 'accept - this' }]), null);
  // Two DIFFERENT reviewed texts fit: no guess between lines.
  const two = [{ content: `a ${DASH} b\na ${String.fromCharCode(0x2013)} b` }];
  assert.equal(recoverReplacementAnchor(`a ${R}${R}${R} b`, two), null);
  // The same text twice is one text: located, then disambiguated by line as any repeated anchor is.
  assert.equal(recoverReplacementAnchor(`a ${R}${R}${R} b`, [{ content: `a ${DASH} b\nx\na ${DASH} b` }]), `a ${DASH} b`);
  // An anchor with no replacement character is untouched.
  assert.equal(recoverReplacementAnchor('const a', [{ content: 'const a' }]), null);
});

test('a loosely copied anchor is located by the reviewed text it stands for', () => {
  const sql = '  const rows = sqlite.prepare(\n    `SELECT id\n       FROM erased_member\n      WHERE x = ?`,\n  ).all(id);\n';
  const guide = '# Guide\n\n3. Choosing "Display name" shows your tag.\n4. Next step.\n';
  const files = { 'scripts/r.mjs': { side: 'head', content: `const a = 1;\n${sql}` }, 'docs/guide.md': { side: 'head', content: guide } };

  // Multi-line anchor with different line breaks and indentation: whitespace-collapsed match.
  const multi = { ...minor, path: 'scripts/r.mjs', anchor: 'sqlite.prepare(\n`SELECT id FROM erased_member WHERE x = ?`,\n)', line: 2 };
  assert.deepEqual(findingRefusals({ fixes: [multi] }, files), []);
  assert.ok(files['scripts/r.mjs'].content.includes(multi.anchor), 'the anchor is now exact snapshot text');
  assert.equal(multi.line, 2);

  // Multi-line anchor of which the snapshot holds only the first line.
  const first = { ...minor, path: 'scripts/r.mjs', anchor: 'const a = 1;\nconst invented = 2;' };
  assert.deepEqual(findingRefusals({ fixes: [first] }, files), []);
  assert.equal(first.anchor, 'const a = 1;');
  assert.equal(first.line, 1);

  // Markdown numbered-list anchor with escaped quotes and a marker spelled differently.
  const list = { ...minor, path: 'docs/guide.md', anchor: '- Choosing \\"Display name\\" shows your tag.' };
  assert.deepEqual(findingRefusals({ fixes: [list] }, files), []);
  assert.equal(list.anchor, 'Choosing "Display name" shows your tag.');
  assert.equal(list.line, 3);

  // Text that is not in the snapshot at all is still refused: a finding must point at real text.
  const fake = { ...minor, path: 'docs/guide.md', anchor: '9. Something the reviewer made up.' };
  assert.equal(findingRefusals({ fixes: [fake] }, files)[0].kind, 'anchor_not_found');
  // Two different reviewed texts fit: no guess.
  assert.equal(recoverLooseAnchor('a  b', [{ content: 'a b\na\tb' }]), null);
  assert.equal(recoverLooseAnchor('a  b', [{ content: 'a b\na b' }]), 'a b');
});

test('a finding still unlocatable after the correction turn is dropped, not the whole review', () => {
  const response = { summary: 'Two things.', fixes: [{ ...blocking, path: 'src/x.ts' }, { ...minor, path: 'src/gone.ts' }] };
  const refusals = [{ index: 1, kind: 'anchor_not_found' }];
  const out = dropUnlocatableFindings(response, refusals);
  assert.deepEqual(out.response.fixes.map(f => f.rule), ['sanitize/leak']);
  assert.deepEqual(out.remaining, []);
  assert.match(out.response.summary, /Dropped 1 finding\(s\) whose anchor was not in the reviewed snapshot: "src\/gone.ts"/);
  assert.match(out.response.summary, /^Two things\./);
  // The summary stays inside the 8000 characters a record keeps.
  const long = dropUnlocatableFindings({ ...response, summary: 'x'.repeat(8000) }, refusals);
  assert.ok(long.response.summary.length <= 8000);
  // A BLOCKING unlocatable finding is never dropped: dropping it would turn REQUEST_CHANGES into COMMENT.
  const blockingGone = { summary: 's', fixes: [{ ...blocking, path: 'src/gone.ts' }, { ...minor, path: 'src/gone2.ts' }] };
  const kept = dropUnlocatableFindings(blockingGone, [{ index: 0, kind: 'anchor_not_found' }, { index: 1, kind: 'anchor_not_found' }]);
  assert.deepEqual(kept.remaining.map(r => r.index), [0], 'the blocking one still fails the review');
  assert.deepEqual(kept.response.fixes.map(f => f.rule), ['sanitize/leak'], 'only the minor one was dropped');
  const onlyBlocking = dropUnlocatableFindings(blockingGone, [{ index: 0, kind: 'anchor_not_found' }]);
  assert.equal(onlyBlocking.remaining.length, 1);
  assert.equal(onlyBlocking.response, blockingGone, 'nothing dropped, answer untouched');
  // Another kind of refusal is not dropped and still fails the review.
  const sev = dropUnlocatableFindings(response, [{ index: 0, kind: 'invalid_severity' }]);
  assert.equal(sev.remaining.length, 1);
  assert.equal(sev.response, response);
});

test('a refusal that reached the snapshot carries its hunk hash, so the next run skips instead of re-posting it', async () => {
  const refused = harness({ result: () => { throw Object.assign(new Error(`too big; ${NO_RETRY}`), { hunkHash: HASH }); } });
  assert.equal((await refused.run()).outcome, 'unreviewed');
  const posted = refused.calls.find(c => c.method === 'POST');
  assert.equal(/** @type {{ hunkHash: string }} */ (parseMarker(posted.body.body)).hunkHash, HASH, 'the refusal review is marked with the snapshot hash, not a head-derived one');
  const again = harness({ reviews: [{ id: 3, state: 'CHANGES_REQUESTED', user: BOT, commit_id: HEAD, body: posted.body.body }],
    result: { response: { summary: 'x', fixes: [] }, model, hunkHash: HASH } });
  assert.equal((await again.run()).skipped, true);
  assert.ok(!again.calls.some(c => c.method === 'POST'));
});

// ---------------------------------------------------------------------------------------------
// A re-review is told what changed since the head the previous review read

const gitIn = cwd => (...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const lines = count => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n') + '\n';
const NO_GIT = spawnSync('git', ['--version']).status !== 0;

/**
 * main, then a `feature` branch whose first commit is the head a previous review read (`reviewed`),
 * a merge of a later main commit into the branch, and one more commit (`head`).
 */
function deltaRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-delta-'));
  t.onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = gitIn(dir);
  const write = (name, content) => fs.writeFileSync(path.join(dir, name), content);
  const commit = message => { git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD').trim(); };
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.email', 't@example.com'], ['user.name', 'T'], ['core.autocrlf', 'false']]) git('config', key, value);
  write('a.ts', lines(10));
  write('b.ts', lines(5));
  write('README.md', 'base\n');
  commit('base');
  git('checkout', '-q', '-b', 'feature');
  write('a.ts', lines(10).replace('line 8\n', 'line eight\n'));
  write('b.ts', lines(5).replace('line 2\n', 'line two\n'));
  const reviewed = commit('reviewed');
  git('checkout', '-q', 'main');
  write('README.md', 'base, later\n');
  commit('main moves on');
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-edit', 'main');
  write('a.ts', lines(10).replace('line 8\n', 'line eight\n').replace('line 3\n', 'line three\n'));
  write('c.ts', 'export const c = 1;\nexport const d = 2;\n');
  const head = commit('fix');
  return { dir, git, reviewed, head, base: git('rev-parse', 'main').trim() };
}

function reviewInput({ dir, git, head, base }, previous) {
  const pr = { title: 't', body: 'b', head: { sha: head }, base: { sha: base, ref: 'main' } };
  const mergeBase = git('merge-base', base, head).trim();
  const built = buildReviewInput(git, { context: { repository: 'o/r', pr: 42, previous }, pr, mergeBase, assets: new Set(),
    scan: blobScanner(['-C', dir]) });
  return JSON.parse(built.input);
}

test('a re-review input names the files and head-side lines changed since the previous reviewed head', { skip: NO_GIT }, (t) => {
  const repo = deltaRepo(t);
  const since = changesSincePreviousReview(repo.git, { previousHeadSha: repo.reviewed, head: repo.head,
    paths: ['a.ts', 'b.ts', 'c.ts'] });
  // b.ts is unchanged since the review; README.md came in with the merge but is not part of the PR.
  assert.deepEqual(since, { previousHeadSha: repo.reviewed, known: true,
    changed: [{ path: 'a.ts', ranges: [[3, 3]] }, { path: 'c.ts', ranges: [[1, 2]] }] });

  const input = reviewInput(repo, { findings: [], reviewedHead: repo.reviewed });
  assert.deepEqual(input.review.sincePreviousReview, { previousHeadSha: repo.reviewed, known: true });
  assert.deepEqual(input.untrusted.changedSincePreviousReview, since.changed);
  assert.deepEqual(input.untrusted.files.map(file => file.path), ['a.ts', 'b.ts', 'c.ts'], 'every file is still sent');
});

test('a first review carries no delta at all, so its input is what it always was', { skip: NO_GIT }, (t) => {
  const repo = deltaRepo(t);
  for (const previous of [{ findings: [] }, null]) {
    const input = reviewInput(repo, previous);
    assert.ok(!('sincePreviousReview' in input.review));
    assert.ok(!('changedSincePreviousReview' in input.untrusted));
  }
});

test('a rebased or force-pushed head falls back to the whole diff and says so', { skip: NO_GIT }, (t) => {
  const repo = deltaRepo(t);
  // Rewrite the branch: the reviewed head is no longer an ancestor of the new head.
  repo.git('reset', '-q', '--soft', repo.base);
  repo.git('commit', '-qm', 'squashed');
  const rewritten = { ...repo, head: repo.git('rev-parse', 'HEAD').trim() };
  const input = reviewInput(rewritten, { findings: [], reviewedHead: repo.reviewed });
  assert.deepEqual(input.review.sincePreviousReview, { previousHeadSha: repo.reviewed, known: false, reason: SINCE_REASONS.rebased });
  assert.match(input.review.sincePreviousReview.reason, /rebased or force-pushed/);
  assert.ok(!('changedSincePreviousReview' in input.untrusted), 'no partial list stands in for the whole diff');

  // A head that cannot be fetched (gone after a force-push) and a review that recorded none say so too.
  const gone = changesSincePreviousReview(repo.git, { previousHeadSha: 'e'.repeat(40), head: rewritten.head, paths: ['a.ts'] });
  assert.deepEqual(gone, { previousHeadSha: 'e'.repeat(40), known: false, reason: SINCE_REASONS.unreachable });
  const unrecorded = reviewInput(rewritten, { findings: [], reviewedHead: null });
  assert.deepEqual(unrecorded.review.sincePreviousReview, { previousHeadSha: null, known: false, reason: SINCE_REASONS.unrecorded });
});

test('a binary change, or one with too many hunks, lists the whole file as changed; a removal marks its gap', () => {
  const raw = path => `:100644 100644 ${'1'.repeat(40)} ${'2'.repeat(40)} M\0${path}\0`;
  const fake = (listing, diffFor) => (...args) => args.includes('--raw') ? listing : args[0] === 'diff' ? diffFor(args.at(-1)) : '';
  const busy = Array.from({ length: MAX_CHANGED_RANGES + 1 }, (_, index) => `@@ -${index * 3 + 1} +${index * 3 + 1} @@\n-x\n+y\n`).join('');
  const since = changesSincePreviousReview(fake(raw('bin.png') + raw('busy.ts'),
    path => path === 'bin.png' ? 'Binary files a/bin.png and b/bin.png differ\n' : busy),
  { previousHeadSha: HEAD, head: BASE, paths: ['bin.png', 'busy.ts'] });
  assert.deepEqual(since.changed, [{ path: 'bin.png' }, { path: 'busy.ts' }]);
  const removal = changesSincePreviousReview(fake(raw('r.ts'), () => '@@ -4,2 +3,0 @@\n-a\n-b\n'),
    { previousHeadSha: HEAD, head: BASE, paths: ['r.ts'] });
  assert.deepEqual(removal.changed, [{ path: 'r.ts', ranges: [[3, 4]] }]);
  // git failing to answer the ancestry question is not a "no": it is not mistaken for a rebase.
  const broken = (...args) => { if (args[0] === 'merge-base') throw Object.assign(new Error('fatal'), { status: 128 }); return ''; };
  assert.throws(() => changesSincePreviousReview(broken, { previousHeadSha: HEAD, head: BASE, paths: [] }), /fatal/);
});

test('previousReviewedHead reads the newest completed review and passes over a refusal', () => {
  const review = (id, outcome, head) => ({ id, state: 'COMMENTED', outcome, body: `marker\n## PR review: ${outcome}\n\n` +
    (head ? `Reviewed head: ${head}\n\n` : '') + 'Summary.' });
  assert.equal(previousReviewedHead([]), undefined, 'a first review');
  assert.equal(previousReviewedHead([review(1, 'unreviewed', HEAD)]), undefined, 'a refusal read no code');
  assert.equal(previousReviewedHead([review(1, 'clean', BASE), review(2, 'unreviewed', HEAD)]), BASE);
  assert.equal(previousReviewedHead([review(1, 'findings', HEAD), review(2, 'clean', BASE)]), BASE);
  assert.equal(previousReviewedHead([review(3, 'clean')]), null, 'a review that did not record its head');
  // The body the producer posts is what it reads back, and a summary cannot forge the line.
  const posted = renderReviewBody({ hunkHash: HASH, headSha: HEAD, summary: `x\nReviewed head: ${BASE}`, findings: [], runUrl: 'u' });
  assert.equal(previousReviewedHead(markerReviews([{ id: 4, state: 'COMMENTED', user: BOT, body: posted }])), HEAD);
});

test('runReview hands the review the previous reviewed head', async () => {
  const prior = { id: 3, state: 'COMMENTED', user: BOT, body: renderReviewBody({ hunkHash: 'c'.repeat(64), headSha: BASE, summary: 'Fine.',
    findings: [], runUrl: 'u' }) };
  let seen;
  await harness({ reviews: [prior], result: ({ context }) => {
    seen = context.previous;
    return { response: { summary: 'Fine.', fixes: [] }, model, reviewedFiles: [], hunkHash: HASH };
  } }).run();
  assert.deepEqual(seen, { findings: [], reviewedHead: BASE });
  let first;
  await harness({ result: ({ context }) => {
    first = context.previous;
    return { response: { summary: 'x', fixes: [] }, model, hunkHash: HASH };
  } }).run();
  assert.deepEqual(first, { findings: [] }, 'a first review has no previous head');
});

test('the prompt tells a re-review what changed and keeps the blocking classes whole-diff', () => {
  const prompt = fs.readFileSync(path.join(ENGINE, 'review-read-only-prompt.md'), 'utf8').replace(/\s+/g, ' ');
  for (const wording of [
    'On a re-review, `review.sincePreviousReview` is present.',
    '`untrusted.changedSincePreviousReview` lists every file this request was sent that changed since that head.',
    'A file you were sent that is not listed is unchanged since the previous review read it.',
    'When `known` is false, `reason` says why (for example, the branch was rebased or force-pushed). Review the whole diff as on a first review.',
    'The four blocking classes have no such limit.',
    'is reported wherever it sits, on changed lines or not, and it is still required.',
    'A new `minor` finding on a line that did not change since the previous review is optional',
  ]) assert.ok(prompt.includes(wording), `prompt says: ${wording}`);
  // The rule this replaced made a new blocking finding off the changed lines optional. It never may.
  assert.ok(!/blocking` finding is required only when/.test(prompt));
});

// the engine call blocks the event loop, GitHub closes the idle keep-alive socket, and the
// next request rejects with `TypeError: fetch failed`. These pin what githubApi resends and what it never does.
const ok = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { date: 'Thu, 12 Nov 2026 01:10:00 GMT' } });
const deadSocket = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });
/** A fetch double that answers from `script` in order and records each call's method. */
function scriptedFetch(script) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    const next = script.shift();
    assert.ok(next, `unexpected extra request: ${init?.method} ${url}`);
    return next();
  };
  return { fetcher: /** @type {typeof fetch} */ (fetcher), calls };
}

test('githubApi resends a GET once when the pooled socket died, and returns the second answer', async () => {
  const { fetcher, calls } = scriptedFetch([() => { throw deadSocket(); }, () => ok({ number: 7 })]);
  const api = githubApi('t', { fetcher });
  assert.deepEqual(await api('repos/o/r/pulls/7'), { number: 7 });
  assert.deepEqual(calls.map(call => call.method), ['GET', 'GET']);
  assert.equal(calls[0].url, calls[1].url);
  assert.equal(api.serverTime, Date.parse('Thu, 12 Nov 2026 01:10:00 GMT'));
});

test('githubApi gives up after one resend: a second network failure is the reviewer failing', async () => {
  const { fetcher, calls } = scriptedFetch([() => { throw deadSocket(); }, () => { throw deadSocket(); }]);
  await assert.rejects(githubApi('t', { fetcher })('repos/o/r/pulls/7'), /fetch failed/);
  assert.equal(calls.length, 2);
});

test('githubApi never resends a write: a POST or PUT whose socket died may have been received', async () => {
  for (const method of ['POST', 'PUT']) {
    const { fetcher, calls } = scriptedFetch([() => { throw deadSocket(); }]);
    await assert.rejects(githubApi('t', { fetcher })('repos/o/r/pulls/7/reviews', method, { event: 'COMMENT' }), /fetch failed/);
    assert.deepEqual(calls.map(call => call.method), [method]);
  }
});

test('githubApi does not resend after a timeout or an HTTP error: neither is a dead socket', async () => {
  const timeout = scriptedFetch([() => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }]);
  await assert.rejects(githubApi('t', { fetcher: timeout.fetcher })('repos/o/r/pulls/7'), { name: 'TimeoutError' });
  assert.equal(timeout.calls.length, 1);

  const refused = scriptedFetch([() => ok({ message: 'Not Found' }, 404)]);
  await assert.rejects(githubApi('t', { fetcher: refused.fetcher })('repos/o/r/pulls/7'), { status: 404 });
  assert.equal(refused.calls.length, 1);
});

// ---------------------------------------------------------------------------------------------
// A provider failure says which class it is, and the job ends by whether the review is required

const PAID_402 = 'paid tier refused (402 no credits); provider openrouter, model vendor/m, status HTTP 402, error code 402';
const FREE_402 = { tier: 'openrouter-free', model: 'vendor/m:free', paidFailure: PAID_402 };

/**
 * reviewSnapshot over a real local repository: git and the blob scan run for real (the clone URL is
 * pointed at the local repository), and `provider` stands in for engine/review-provider.sh.
 * @param {{ onTestFinished: (fn: () => void) => void }} t
 * @param {(options: { env: Record<string, string> }) => unknown} provider
 */
function snapshotWith(t, provider, { now = Date.now } = {}) {
  const repo = deltaRepo(t);
  repo.git('update-ref', 'refs/pull/42/head', repo.head);
  const execute = (file, args, options) => {
    if (file === 'bash') return provider(options);
    const real = file === 'git' ? args.map(arg => (arg === 'https://github.com/o/r.git' ? repo.dir : arg)) : args;
    return execFileSync(file, real, options);
  };
  const pr = { number: 42, title: 't', body: 'b', head: { sha: repo.head, ref: 'feature' }, base: { sha: repo.base, ref: 'main' }, user: { login: 'dev' } };
  return () => reviewSnapshot(/** @type {any} */ ({ repository: 'o/r', pr: 42, previous: { findings: [] } }), /** @type {any} */ (pr),
    { ...process.env, GH_TOKEN: 't' }, { execute: /** @type {any} */ (execute), mask: () => {}, now });
}

/**
 * A provider that answers: writes response.json, model.json and the raw API answer where the caller
 * reads them. The model's text is the answer itself (complete JSON) unless `content` says otherwise.
 */
const answers = (response, answerModel, content = typeof response === 'string' ? response : JSON.stringify(response)) => ({ env }) => {
  fs.writeFileSync(path.join(env.REVIEW_OUTPUT, 'response.json'), typeof response === 'string' ? response : JSON.stringify(response));
  fs.writeFileSync(path.join(env.REVIEW_OUTPUT, 'model.json'), JSON.stringify(answerModel));
  fs.writeFileSync(path.join(env.REVIEW_OUTPUT, 'raw-response.json'), JSON.stringify({ choices: [{ message: { content } }] }));
  return '';
};

/**
 * The pinned engine's handling of the model's text (SeriousGeese/ci-tooling engine/extract-fixes.py at the
 * review job's `actions/engine` pin), for text none of its parsing strategies reads: its last resort, Strategy 5,
 * `{"fixes": [], "summary": content.strip()[:500]}`, which the engine accepts (a `fixes` key and a
 * non-empty summary) and the driver then read as a clean review.
 * @param {string} content
 */
const engineLastResort = content => ({ fixes: [], summary: Array.from(content.trim()).slice(0, 500).join('') });
/** A provider whose paid answer was `content`, which reached the driver through the engine's last resort. */
const answersCutOff = (content, answerModel = model) => answers(engineLastResort(content), answerModel, content);

/** @param {() => unknown} run @param {string | null | undefined} expected */
function throwsClass(run, expected) {
  let caught;
  try { run(); } catch (failure) { caught = failure; }
  assert.ok(caught, 'the snapshot threw');
  assert.equal(/** @type {{ providerOutcome?: string }} */ (caught).providerOutcome, expected, String(/** @type {Error} */ (caught).message));
}

test('a provider process that died is classed by its "Paid tier:" line, its timeout or nothing', { skip: NO_GIT }, (t) => {
  const died = stderr => () => { throw Object.assign(new Error('Command failed'), { status: 2, stderr }); };
  throwsClass(snapshotWith(t, died(`engine noise\nPaid tier: ${PAID_402}\n`)), 'refused');
  throwsClass(snapshotWith(t, died('Paid tier: paid tier refused (429 rate limited); status HTTP 429\n')), 'quota');
  throwsClass(snapshotWith(t, died('Paid tier: paid tier failed; status HTTP 502\n')), 'provider-error');
  // An exit 2 that names no outage, and a misconfiguration, carry no outage class: red.
  throwsClass(snapshotWith(t, died('curl: (7) failed to connect\n')), null);
  throwsClass(snapshotWith(t, died('Paid tier: paid tier refused (401: key rejected); status HTTP 401\n')), null);
  // A wrapper failure (not exit 2) is not the provider's.
  throwsClass(snapshotWith(t, () => { throw Object.assign(new Error('Command failed'), { status: 127, stderr: 'jq: command not found' }); }), null);
  throwsClass(snapshotWith(t, () => { throw Object.assign(new Error('spawnSync bash ETIMEDOUT'), { code: 'ETIMEDOUT', signal: 'SIGTERM' }); }), 'timeout');
});

test('an answer that is not a review is malformed; from a free tier it is the paid tier\'s class', { skip: NO_GIT }, (t) => {
  throwsClass(snapshotWith(t, answers('not json {', model)), 'malformed');
  throwsClass(snapshotWith(t, answers({ summary: 1, fixes: [] }, model)), 'malformed');
  throwsClass(snapshotWith(t, answers({ summary: 's' }, model)), 'malformed');
  throwsClass(snapshotWith(t, answers({ summary: 's' }, FREE_402)), 'refused');
  // An ill-shaped PAID answer that could still hold a finding carries no class (red).
  throwsClass(snapshotWith(t, answers({ summary: { a: 1 }, fixes: [blocking] }, model)), null);
  throwsClass(snapshotWith(t, answers({ summary: 's', fixes: { blocking: [blocking] } }, model)), null);
});

test('a missing or unreadable provider output is the wrapper\'s failure, not malformed: unclassed (red)', { skip: NO_GIT }, (t) => {
  // The wrapper exited 0 and wrote nothing.
  throwsClass(snapshotWith(t, () => ''), undefined);
  // It wrote the answer but not model.json.
  throwsClass(snapshotWith(t, ({ env }) => { fs.writeFileSync(path.join(env.REVIEW_OUTPUT, 'response.json'), '{"summary":"s","fixes":[]}'); return ''; }), undefined);
  // model.json is the wrapper's own jq output: if it does not parse, the wrapper failed.
  throwsClass(snapshotWith(t, ({ env }) => { fs.writeFileSync(path.join(env.REVIEW_OUTPUT, 'response.json'), '{"summary":"s","fixes":[]}');
    fs.writeFileSync(path.join(env.REVIEW_OUTPUT, 'model.json'), '{not json'); return ''; }), undefined);
  // A read response that does not parse is malformed only when its text could not hold a finding.
  throwsClass(snapshotWith(t, answers('not json {', model)), 'malformed');
  throwsClass(snapshotWith(t, answers('{"summary":"x","fixes":[{"path":"a.ts","line":3,"rule":"x","anc', model)), null);
});

test('a free-tier answer is handed back with none of its findings located or corrected; its class is the paid tier\'s', { skip: NO_GIT }, (t) => {
  const unlocatable = { summary: 's', fixes: [{ ...blocking, path: 'a.ts', line: 1, anchor: 'NOT IN THE FILE AT ALL' }] };
  const once = (answerModel) => {
    let asked = 0;
    const result = snapshotWith(t, (options) => { asked += 1; return answers(unlocatable, answerModel)(options); })();
    assert.equal(asked, 1, 'no correction is asked of a tier that may not issue a verdict');
    assert.equal(paidTier(result.model), false);
    return classifyUnadmittedTier(result.model);
  };
  assert.equal(once(FREE_402), 'refused');
  // A free tier that answered with no outage reason for the paid tier: no class, red.
  assert.equal(once({ tier: 'openrouter-free', model: 'vendor/m:free' }), null);
  // From the paid tier the same refusal is NOT a provider failure: it stays unclassed (red).
  throwsClass(snapshotWith(t, answers(unlocatable, model)), undefined);
});

test('a clean paid answer from the snapshot still reviews', { skip: NO_GIT }, (t) => {
  const result = /** @type {any} */ (snapshotWith(t, answers({ summary: 'Fine.', fixes: [] }, model))());
  assert.deepEqual(result.response, { summary: 'Fine.', fixes: [] });
  assert.deepEqual(result.model, model);
});

test('runReview carries the provider class on the failure it throws, and only the provider\'s', async () => {
  /** @returns {Promise<any>} */
  const caughtFrom = async h => { try { await h.run(); } catch (failure) { return failure; } return assert.fail('runReview did not throw'); };
  const credits = await caughtFrom(harness({ result: { response: { summary: 'x', fixes: [] }, hunkHash: HASH, model: FREE_402 } }));
  assert.deepEqual([credits.code, credits.providerOutcome], ['REVIEW_FAILED', 'refused']);
  const free = await caughtFrom(harness({ result: { response: { summary: 'x', fixes: [] }, hunkHash: HASH, model: { tier: 'openrouter', model: 'vendor/m:free' } } }));
  assert.equal(free.providerOutcome, null, 'a free tier with no outage reason for the paid tier is not an outage');
  const tagged = await caughtFrom(harness({ result: () => { throw Object.assign(new Error('x'), { status: 2, providerOutcome: 'quota' }); } }));
  assert.deepEqual([tagged.code, tagged.providerOutcome], ['REVIEW_FAILED', 'quota']);
  // A child that died with no class (git, the blob scan) is not the provider's.
  const git = await caughtFrom(harness({ result: () => { throw Object.assign(new Error('boom'), { status: 128 }); } }));
  assert.equal(git.providerOutcome, undefined);
  // The paid tier answered a finding normalizeFindings refuses: NOT classed (it may hold a blocking
  // finding), nothing posted, red either way.
  const bad = harness({ result: { response: { summary: 'x', fixes: [{ ...minor, severity: 'major' }] }, model, hunkHash: HASH } });
  const refusedByNormalize = await caughtFrom(bad);
  assert.equal(refusedByNormalize.providerOutcome, undefined);
  assert.ok(!bad.calls.some(c => c.method === 'POST'));
});

/** finishJob over a stubbed review. */
async function finish({ required, run }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-finish-'));
  const env = { GITHUB_OUTPUT: path.join(dir, 'out'), GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), ...(required === undefined ? {} : { REVIEW_REQUIRED: required }) };
  const lines = [];
  try {
    const code = await finishJob({ env, run, log: line => lines.push(line) });
    const read = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
    return { code, lines, output: read(env.GITHUB_OUTPUT), summary: read(env.GITHUB_STEP_SUMMARY) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const REQUIRED = 'true';
const NOT_REQUIRED = 'false';
const refusal = () => Promise.reject(Object.assign(new Error(`Review was answered by tier "openrouter-free". Why the paid tier did not answer: ${PAID_402}.`),
  { code: 'REVIEW_FAILED', providerOutcome: 'refused' }));

test('finishJob: a 402 on a review that is not required ends green with a warning', async () => {
  const r = await finish({ required: NOT_REQUIRED, run: refusal });
  assert.equal(r.code, 0);
  assert.match(r.lines[0], /^::warning title=Review not answered \(not required\)::/);
  assert.ok(!r.lines.some(line => line.startsWith('::error')));
  assert.equal(r.output, 'verdict=no-verdict-not-required\nprovider=refused\nprovider_class=refused\n');
  assert.match(r.summary, /Review not answered \(not required\)/);
});

test('finishJob: the same 402 on a REQUIRED review is red, as before', async () => {
  const r = await finish({ required: REQUIRED, run: refusal });
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /^::error title=PR review failed::Review was answered by tier/);
  assert.equal(r.output, 'verdict=no-verdict\nprovider=refused\nprovider_class=refused\n');
});

test('finishJob: a missing or empty `required` counts as required', async () => {
  assert.equal((await finish({ required: undefined, run: refusal })).code, 1);
  assert.equal((await finish({ required: '', run: refusal })).code, 1);
});

test('finishJob: a failure that is not the provider\'s is red whether or not the review is required', async () => {
  const r = await finish({ required: NOT_REQUIRED, run: () => Promise.reject(new Error('GitHub did not return the posted review')) });
  assert.equal(r.code, 1);
  assert.match(r.lines[0], /^::error title=PR review failed::GitHub did not return/);
  assert.equal(r.output, 'verdict=error\nprovider=\nprovider_class=\n');
});

test('finishJob: a published review is green either way and says so in its outputs', async () => {
  const clean = await finish({ required: REQUIRED, run: async () => ({ outcome: 'clean' }) });
  assert.deepEqual([clean.code, clean.lines, clean.output], [0, [], 'verdict=approved\nprovider=answered\nprovider_class=\n']);
  const blocked = await finish({ required: NOT_REQUIRED, run: async () => ({ outcome: 'findings' }) });
  assert.deepEqual([blocked.code, blocked.output], [0, 'verdict=changes-requested\nprovider=answered\nprovider_class=\n']);
  const skipped = await finish({ required: REQUIRED, run: async () => ({ outcome: 'skipped' }) });
  assert.deepEqual([skipped.code, skipped.output], [0, 'verdict=skipped\nprovider=\nprovider_class=\n']);
});

test('finishJob: only an outage class passes through a thrown failure; anything else is red', async () => {
  for (const providerOutcome of ['clean', 'findings', 'skipped', 'no-verdict', null, 42, ['refused']]) {
    const r = await finish({ required: NOT_REQUIRED, run: () => Promise.reject(Object.assign(new Error('x'), { providerOutcome })) });
    assert.deepEqual([r.code, r.output], [1, 'verdict=error\nprovider=\nprovider_class=\n'], String(providerOutcome));
  }
});

// ---------------------------------------------------------------------------------------------
// A PAID answer with a located BLOCKING finding is never laundered into
// "the provider refused". End to end: the real snapshot (git, blob scan, locating the finding),
// the real runReview and finishJob; only the provider process and the GitHub API are stubbed.

const LOCATED = { ...blocking, path: 'a.ts', line: 3, anchor: 'line three' };

/** @param {{ onTestFinished: (fn: () => void) => void }} t @param {object} response @param {object} [answerModel] */
async function e2eJob(t, response, answerModel = model, provider = answers(response, answerModel), required = NOT_REQUIRED) {
  const repo = deltaRepo(t);
  repo.git('update-ref', 'refs/pull/42/head', repo.head);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-e2e-'));
  t.onTestFinished(() => fs.rmSync(out, { recursive: true, force: true }));
  const env = { ...process.env, GH_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', REVIEW_PR_NUMBER: '42', GITHUB_RUN_ID: '7',
    GITHUB_RUN_ATTEMPT: '1', GITHUB_OUTPUT: path.join(out, 'out'), GITHUB_STEP_SUMMARY: path.join(out, 'summary'), REVIEW_REQUIRED: required };
  let asked = 0;
  const execute = (file, args, options) => {
    if (file === 'bash') { asked += 1; return provider(options); }
    return execFileSync(file, file === 'git' ? args.map(arg => (arg === 'https://github.com/o/r.git' ? repo.dir : arg)) : args, options);
  };
  const posts = [];
  const live = () => ({ number: 42, title: 't', body: 'b', state: 'open', draft: false, head: { sha: repo.head, ref: 'feature' },
    base: { sha: repo.base, ref: 'main', repo: { full_name: 'o/r' } }, user: { login: 'dev' } });
  const api = async (endpoint, method = 'GET', body) => {
    if (endpoint === 'repos/o/r/pulls/42') return live();
    if (endpoint.startsWith('repos/o/r/pulls/42/reviews?')) return [];
    if (endpoint === 'repos/o/r/pulls/42/reviews' && method === 'POST') { posts.push(body); return { id: 99 }; }
    if (endpoint === 'repos/o/r/pulls/42/reviews/99' && method === 'GET') {
      const sent = posts.at(-1);
      return { id: 99, state: sent.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED', user: BOT, body: sent.body, commit_id: sent.commit_id };
    }
    throw new Error(`unexpected ${method} ${endpoint}`);
  };
  const review = (context, pr, reviewEnv, options) => reviewSnapshot(context, pr, reviewEnv, { ...options, execute: /** @type {any} */ (execute), mask: () => {} });
  const code = await finishJob({ env, run: () => runReview({ env, api: /** @type {any} */ (api), review, log: () => {} }), log: () => {} });
  return { code, asked, posts, output: fs.readFileSync(env.GITHUB_OUTPUT, 'utf8') };
}

test('control (real snapshot): the well-formed located blocking finding is posted as REQUEST_CHANGES', { skip: NO_GIT }, async (t) => {
  const r = await e2eJob(t, { summary: 'A leak.', fixes: [LOCATED] });
  assert.equal(r.posts[0]?.event, 'REQUEST_CHANGES');
  assert.equal(r.output, 'outcome=findings\nskipped=false\nreview_id=99\nverdict=changes-requested\nprovider=answered\nprovider_class=\n');
});

for (const [name, fix] of [
  ['a 201-character rule', { ...LOCATED, rule: 'r'.repeat(201) }],
  ['an extra `id` key', { ...LOCATED, id: 'F-1' }],
  ['an extra `status` key', { ...LOCATED, status: 'dismissed' }],
  ['an empty action', { ...LOCATED, action: '' }],
]) {
  test(`real snapshot: a located BLOCKING finding with ${name} is red on a review that is not required, never "provider refused"`, { skip: NO_GIT }, async (t) => {
    const r = await e2eJob(t, { summary: 'A leak.', fixes: [fix] });
    assert.equal(r.asked, 1, 'the paid tier answered once; the finding was located, so no correction turn');
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.output, /provider=refused|no-verdict-not-required/);
    assert.equal(r.output, 'verdict=error\nprovider=\nprovider_class=\n');
    assert.equal(r.posts.length, 0);
  });
}

// The engine accepts any object with a `fixes` key and a non-empty
// summary of any type. A paid answer shaped that way that carries the located BLOCKING finding is red.
for (const [name, response] of [
  ['a summary that is an object', { summary: { overview: 'A leak.' }, fixes: [LOCATED] }],
  ['a summary that is a list of points', { summary: ['A leak.'], fixes: [LOCATED] }],
  ['`fixes` grouped by severity (an object)', { summary: 'A leak.', fixes: { blocking: [LOCATED], minor: [] } }],
]) {
  test(`real snapshot: a paid answer with ${name} beside the located blocking finding is red, never "provider refused"`, { skip: NO_GIT }, async (t) => {
    const r = await e2eJob(t, response);
    assert.equal(r.code, 1);
    assert.equal(r.output, 'verdict=error\nprovider=\nprovider_class=\n');
    assert.equal(r.posts.length, 0);
  });
}

// ---------------------------------------------------------------------------------------------
// a paid answer that is not one complete JSON review reached the driver through the
// engine's last resort as `{ fixes: [], summary: <its text> }` and was posted as a CLEAN review: a
// required review passed with its blocking finding lost. Three shapes of that answer,
// through the real snapshot, runReview and finishJob; only the provider and GitHub are stubbed.

const LOCATED_JSON = JSON.stringify(LOCATED);
const CUT_OFF_SHAPES = [
  ['JSON cut off after one complete blocking finding', `{"summary":"A token leak.","fixes":[${LOCATED_JSON},{"path":"a.ts","line":`],
  ['the same answer inside a code fence', `\`\`\`json\n{"summary":"A token leak.","fixes":[${LOCATED_JSON},{"path":"a.ts","li`],
  ['prose naming a blocking finding', 'One blocking defect: a.ts line 3 (`line three`) writes the session token to the log. Drop the log call.'],
];

for (const [name, content] of CUT_OFF_SHAPES) {
  for (const [plan, required] of [['required', REQUIRED], ['not-required', NOT_REQUIRED]]) {
    test(`real snapshot: ${name} is red on a ${plan} review, never posted as clean`, { skip: NO_GIT }, async (t) => {
      const r = await e2eJob(t, engineLastResort(content), model, answersCutOff(content), required);
      assert.equal(r.asked, 1);
      assert.equal(r.code, 1);
      assert.equal(r.posts.length, 0, 'nothing was posted');
      assert.equal(r.output, 'verdict=error\nprovider=\nprovider_class=\n');
      assert.doesNotMatch(r.output, /approved|no-verdict-not-required|outcome=clean/);
    });
  }
}

test('real snapshot: plain prose that names nothing is malformed: red when required, a warning when not', { skip: NO_GIT }, async (t) => {
  const prose = 'Looks good to me.';
  const required = await e2eJob(t, engineLastResort(prose), model, answersCutOff(prose), REQUIRED);
  assert.deepEqual([required.code, required.posts.length, required.output], [1, 0, 'verdict=no-verdict\nprovider=refused\nprovider_class=malformed\n']);
  const optional = await e2eJob(t, engineLastResort(prose), model, answersCutOff(prose), NOT_REQUIRED);
  assert.deepEqual([optional.code, optional.posts.length, optional.output], [0, 0, 'verdict=no-verdict-not-required\nprovider=refused\nprovider_class=malformed\n']);
});

test('real snapshot: a complete answer still posts, whole or in a closed fence with prose around it', { skip: NO_GIT }, async (t) => {
  const answer = { summary: 'A token leak.', fixes: [LOCATED] };
  const whole = await e2eJob(t, answer, model, answers(answer, model, JSON.stringify(answer, null, 2)), REQUIRED);
  assert.equal(whole.posts[0]?.event, 'REQUEST_CHANGES');
  assert.equal(whole.output, 'outcome=findings\nskipped=false\nreview_id=99\nverdict=changes-requested\nprovider=answered\nprovider_class=\n');
  const fenced = await e2eJob(t, answer, model, answers(answer, model, `Here is the review.\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`\n`), REQUIRED);
  assert.equal(fenced.posts[0]?.event, 'REQUEST_CHANGES');
  const clean = { summary: 'No defects.', fixes: [] };
  const fine = await e2eJob(t, clean, model, answers(clean, model, `\`\`\`json\n${JSON.stringify(clean)}\n\`\`\``), REQUIRED);
  assert.equal(fine.posts[0]?.event, 'COMMENT');
  assert.match(fine.output, /^outcome=clean\n/);
});

test('a paid answer with no raw answer beside it is the wrapper\'s failure, red', { skip: NO_GIT }, async (t) => {
  const answer = { summary: 'Fine.', fixes: [] };
  const noRaw = ({ env }) => {
    answers(answer, model)({ env });
    fs.rmSync(path.join(env.REVIEW_OUTPUT, 'raw-response.json'));
    return '';
  };
  const r = await e2eJob(t, answer, model, noRaw, NOT_REQUIRED);
  assert.deepEqual([r.code, r.posts.length, r.output], [1, 0, 'verdict=error\nprovider=\nprovider_class=\n']);
});

test('a list or object beside `summary` and `fixes` is not posted as clean (a `findings` key)', { skip: NO_GIT }, async (t) => {
  const answer = { summary: 'A leak.', fixes: [], findings: [LOCATED] };
  const r = await e2eJob(t, answer, model, answers(answer, model), REQUIRED);
  assert.deepEqual([r.code, r.posts.length, r.output], [1, 0, 'verdict=error\nprovider=\nprovider_class=\n']);
  // A scalar beside them is harmless and ignored.
  const scalar = { summary: 'Fine.', fixes: [], verdict: 'approve' };
  assert.match((await e2eJob(t, scalar, model, answers(scalar, model), REQUIRED)).output, /^outcome=clean\n/);
});

test('completeAnswer and answerTextMayHoldFindings', () => {
  const answer = { summary: 's', fixes: [] };
  assert.equal(completeAnswer(answer, '{"fixes":[],"summary":"s"}'), true);
  assert.equal(completeAnswer(answer, ' \n```json\n{"summary":"s","fixes":[]}\n```'), true);
  assert.equal(completeAnswer({ fixes: [minor] }, JSON.stringify([minor])), true, 'a bare list, as the engine wraps it');
  assert.equal(completeAnswer(engineLastResort('LGTM'), 'LGTM'), false);
  assert.equal(completeAnswer(answer, '{"summary":"s","fixes":[]'), false);
  assert.equal(completeAnswer(answer, '{"summary":"other","fixes":[]}'), false, 'complete JSON, but not the answer handed over');
  for (const [, content] of CUT_OFF_SHAPES) assert.equal(answerTextMayHoldFindings(content), true, content);
  for (const text of ['LGTM', 'Looks good to me.', '']) assert.equal(answerTextMayHoldFindings(text), false, text);
  assert.equal(rawAnswerText('{"choices":[{"message":{"content":"<think>hm</think>{\\"a\\":1}<think>cut"}}]}'), '{"a":1}');
  assert.equal(rawAnswerText('not json'), null);
  assert.equal(rawAnswerText('{"choices":[]}'), null);
});

test('a missing provider output file is red on a review that is not required', { skip: NO_GIT }, async (t) => {
  const r = await e2eJob(t, {}, model, () => '');
  assert.equal(r.code, 1);
  assert.equal(r.output, 'verdict=error\nprovider=\nprovider_class=\n');
  assert.equal(r.posts.length, 0);
});

test('textMayHoldFindings: a non-empty `fixes` or list in unparsed text could hold a finding', () => {
  for (const text of ['{"fixes":[{"path', '{"summary":"s","fixes": {"blocking"', '[{"path":"a', '{"fixes":null']) assert.equal(textMayHoldFindings(text), true, text);
  for (const text of ['not json {', '{"fixes": []', '{"fixes":[  ] ,', '[]', '', '{"summary":"cut']) assert.equal(textMayHoldFindings(text), false, text);
});

test('mayHoldFindings: only an answer with nothing that could be a finding is malformed', () => {
  for (const response of [{ summary: 1, fixes: [blocking] }, { fixes: { blocking: [blocking] } }, { fixes: null }, { fixes: 'x' }, [blocking],
    // These must not end NEUTRAL on a review that is not required.
    { summary: { overview: 'A leak.' }, fixes: [], findings: [blocking] }, { summary: { finding: blocking }, fixes: [] }, { summary: 7, fixes: [], findings: [blocking] }]) {
    assert.equal(mayHoldFindings(response), true, JSON.stringify(response));
  }
  for (const response of [{ summary: 1, fixes: [] }, { summary: 's' }, null, 'text', 7, [], {}]) {
    assert.equal(mayHoldFindings(response), false, JSON.stringify(response));
  }
});

test('a paid answer of a blocking finding plus 100 minor ones (101 findings) is red, never "provider refused"', async () => {
  const r = await finish({ required: NOT_REQUIRED,
    run: () => harness({ result: { response: { summary: 'Many.', fixes: [blocking, ...Array.from({ length: 100 }, () => minor)] }, model, hunkHash: HASH } }).run() });
  assert.deepEqual([r.code, r.output], [1, 'verdict=error\nprovider=\nprovider_class=\n']);
});

// ---------------------------------------------------------------------------------------------
// Cases that mutation testing of the outcome rules named

test('a NO_RETRY refusal of the PR that carries a class is still POSTED as a block, not thrown as an outage', async () => {
  const h = harness({ result: () => { throw Object.assign(new Error(`too big; ${NO_RETRY}`), { hunkHash: HASH, providerOutcome: 'refused' }); } });
  const r = await finish({ required: NOT_REQUIRED, run: () => h.run() });
  assert.deepEqual([r.code, r.output], [0, 'verdict=changes-requested\nprovider=\nprovider_class=\n']);
  assert.equal(h.calls.find(c => c.method === 'POST')?.body.event, 'REQUEST_CHANGES');
});

test('a spent time budget before the provider is asked is a timeout', { skip: NO_GIT }, (t) => {
  let calls = 0;
  const now = () => (calls++ === 0 ? 0 : Number.MAX_SAFE_INTEGER);
  let asked = 0;
  throwsClass(snapshotWith(t, () => { asked += 1; return ''; }, { now }), 'timeout');
  assert.equal(asked, 0, 'the provider was never asked');
});

test('the correction turn timing out is a timeout; a free-tier first answer gets no correction turn', { skip: NO_GIT }, (t) => {
  const unlocatable = { summary: 's', fixes: [{ ...blocking, path: 'a.ts', line: 1, anchor: 'NOT IN THE FILE AT ALL' }] };
  const thenTimeout = (first) => {
    let call = 0;
    return (options) => {
      call += 1;
      if (call === 1) return answers(unlocatable, first)(options);
      throw Object.assign(new Error('spawnSync bash ETIMEDOUT'), { code: 'ETIMEDOUT', signal: 'SIGTERM' });
    };
  };
  throwsClass(snapshotWith(t, thenTimeout(model)), 'timeout');
  // A free-tier first answer is never corrected, so there is no second call to time out.
  assert.equal(paidTier(snapshotWith(t, thenTimeout(FREE_402))().model), false);
});

test('the entry point exits 1 when the review fails, and when finishJob itself throws', () => {
  const script = path.join(ENGINE, 'review-read-only.mjs');
  const base = { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' };
  const failed = spawnSync(process.execPath, [script, 'review'], { encoding: 'utf8', env: base });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /::error title=PR review failed::/);
  // GITHUB_OUTPUT a directory: writing the outputs throws inside finishJob.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-entry-'));
  try {
    const threw = spawnSync(process.execPath, [script, 'review'], { encoding: 'utf8', env: { ...base, GITHUB_OUTPUT: dir } });
    assert.equal(threw.status, 1, threw.stderr);
    assert.match(threw.stderr, /::error title=PR review failed::/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
