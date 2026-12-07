import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createEngineHarness, enginePath, forEachProfile, type Harness } from '../harness/engine.js';

/**
 * The review-signal hold (CICD_REVIEW_SIGNAL_PATHS / CICD_REVIEW_SIGNAL_LABEL).
 *
 * Some paths are risky enough that green CI is not enough to merge them. A
 * consumer saw four PRs that changed its scanner and fix recipes merge on green
 * CI within minutes of opening, and every one of them needed a follow-up fix for
 * a wrong automatic edit. Its own reviewer then learned to hold such PRs until a
 * person vouched for the head commit. This engine did not have that hold, so
 * adopting it would have quietly dropped it: a shadow run could not show the gap,
 * because a shadow is never eligible to merge.
 *
 * What the hold must do, in order of how much damage its absence causes:
 *   1. never merge a gated PR without the label or an approving review of the
 *      head commit, re-read at merge time, failing CLOSED;
 *   2. never push a bot fix onto a gated PR (the signal vouches for what a
 *      person read, not for code the bot adds after);
 *   3. stay green while waiting on a person, go red when the lookup failed;
 *   4. say on the PR why it is open and what unblocks it.
 */

const script = readFileSync(enginePath, 'utf8');
const GATED = '^packages/(core|cli)/src/';
const HEAD = 'aaaaaaaaaaaa';
const PAID_MODEL = 'z-ai/glm-5.2';

let h: Harness;
let commentFile: string;

beforeAll(() => {
  h = createEngineHarness({
    prNumber: 8511,
    // Same discipline as merge-hold.test.ts: no --repo, no answer.
    ghScript: `
case " $* " in
  *" --repo "*) ;;
  *) echo "failed to run git: fatal: not a git repository" >&2; exit 1 ;;
esac
if [ "\${STUB_RC:-0}" != "0" ]; then
  echo "\${STUB_STDERR:-gh: Bad credentials (HTTP 401)}" >&2
  exit "$STUB_RC"
fi
case " $* " in
  *" --json files,changedFiles,labels,latestReviews,headRefOid "*) printf '%s' "$STUB_PR_JSON" ;;
  *) echo "gh-stub: unmodelled call: $*" >&2; exit 1 ;;
esac
`,
  });
  commentFile = path.join(h.dir, 'comment.md');
});

afterAll(() => h.cleanup());

type Review = { state: string; oid: string; assoc?: string };
function prJson(opts: {
  files: string[];
  changedFiles?: number;
  labels?: string[];
  reviews?: Review[];
}) {
  return JSON.stringify({
    files: opts.files.map((p) => ({ path: p })),
    changedFiles: opts.changedFiles ?? opts.files.length,
    labels: (opts.labels ?? []).map((name) => ({ name })),
    latestReviews: (opts.reviews ?? []).map((r) => ({
      state: r.state,
      commit: { oid: r.oid },
      authorAssociation: r.assoc ?? 'COLLABORATOR',
    })),
    headRefOid: HEAD,
  });
}

const last = (out: string) => out.split('\n').filter((l) => l.trim() !== '').pop()?.trim() ?? '';

function status(json: string, env: Record<string, string> = {}) {
  return h.run({
    body: 'review_signal_status',
    env: { CICD_REVIEW_SIGNAL_PATHS: GATED, STUB_PR_JSON: json, ...env },
  });
}

describe('review_signal_status', () => {
  it('is off, and makes no call at all, when no pattern is configured', () => {
    const r = h.run({ body: 'review_signal_status', env: { CICD_REVIEW_SIGNAL_PATHS: '' } });
    expect(last(r.stdout)).toBe('not_needed');
    expect(r.calls).toEqual([]);
  });

  it('is not needed when no changed path matches', () => {
    expect(last(status(prJson({ files: ['README.md', 'docs/x.md'] })).stdout)).toBe('not_needed');
  });

  it('is missing when a gated path changed and nobody vouched for it', () => {
    expect(last(status(prJson({ files: ['packages/core/src/a.ts'] })).stdout)).toBe('missing');
  });

  it('is present with the label, matched case-insensitively', () => {
    const json = prJson({ files: ['packages/cli/src/b.ts'], labels: ['Reviewed'] });
    expect(last(status(json).stdout)).toBe('present');
  });

  it('honours a configured label name', () => {
    const json = prJson({ files: ['packages/cli/src/b.ts'], labels: ['second-look'] });
    expect(last(status(json, { CICD_REVIEW_SIGNAL_LABEL: 'second-look' }).stdout)).toBe('present');
    expect(last(status(json).stdout)).toBe('missing');
  });

  it('is present with an approving review of the HEAD commit from a collaborator', () => {
    const json = prJson({ files: ['packages/core/src/a.ts'], reviews: [{ state: 'APPROVED', oid: HEAD }] });
    expect(last(status(json).stdout)).toBe('present');
  });

  it('does not accept an approval of an older commit', () => {
    // An approval vouches for what the reviewer read. A push after it is unread.
    const json = prJson({ files: ['packages/core/src/a.ts'], reviews: [{ state: 'APPROVED', oid: 'cccccccccccc' }] });
    expect(last(status(json).stdout)).toBe('missing');
  });

  it('does not accept an approval from someone outside the repo', () => {
    // The repo is public: anyone can leave an approving review.
    const json = prJson({
      files: ['packages/core/src/a.ts'],
      reviews: [{ state: 'APPROVED', oid: HEAD, assoc: 'NONE' }],
    });
    expect(last(status(json).stdout)).toBe('missing');
  });

  it('fails closed on a truncated file list, even when the listed files are ungated', () => {
    // gh lists at most 100 files. The unlisted ones may be gated.
    const json = prJson({ files: ['README.md'], changedFiles: 150 });
    expect(last(status(json).stdout)).toBe('missing');
  });

  it('fails closed, and logs why, when the PR cannot be read', () => {
    const out = status('', { STUB_RC: '4', STUB_STDERR: 'gh: API rate limit exceeded' }).stdout;
    expect(last(out)).toBe('lookup_failed');
    expect(out).toContain('review-signal lookup FAILED (rc=4)');
    expect(out).toContain('gh: API rate limit exceeded');
  });

  it('fails closed on a pattern jq cannot apply', () => {
    const out = status(prJson({ files: ['packages/core/src/a.ts'] }), { CICD_REVIEW_SIGNAL_PATHS: '(' }).stdout;
    expect(last(out)).toBe('lookup_failed');
  });

  it('passes an explicit repository, like every other gh call', () => {
    const r = status(prJson({ files: ['README.md'] }));
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toContain('--repo SeriousGeese/example');
  });
});

/** merge_pr with the four earlier holds stubbed clear, so only the signal decides. */
function mergeAttempt(json: string, env: Record<string, string> = {}) {
  return h.run({
    body: [
      'has_do_not_merge_label() { return 1; }',
      'stacked_base_violation() { return 1; }',
      'unmet_dependencies() { return 1; }',
      'would_orphan_children() { return 1; }',
      'wait_for_mergeable() { echo "REACHED-MERGEABLE"; return 1; }',
      'rc=0; merge_pr || rc=$?',
      'echo "rc=$rc signal=${REVIEW_SIGNAL:-none} result=$(merge_refused_result)"',
    ].join('\n'),
    env: { CICD_REVIEW_SIGNAL_PATHS: GATED, STUB_PR_JSON: json, ...env },
  }).stdout;
}

describe('merge_pr holds a gated PR', () => {
  it('holds without the signal, green, and never reaches the merge', () => {
    const out = mergeAttempt(prJson({ files: ['packages/core/src/a.ts'] }));
    expect(last(out)).toBe('rc=1 signal=missing result=held_awaiting_review');
    expect(out).not.toContain('REACHED-MERGEABLE');
    expect(out).toContain('MERGE WAITING');
  });

  it('goes on to the merge once the signal is there', () => {
    const out = mergeAttempt(prJson({ files: ['packages/core/src/a.ts'], labels: ['reviewed'] }));
    expect(out).toContain('REACHED-MERGEABLE');
    expect(out).toContain('signal=none');
  });

  it('fails closed, red, when the lookup fails at merge time', () => {
    const out = mergeAttempt('', { STUB_RC: '4' });
    expect(last(out)).toBe('rc=1 signal=lookup_failed result=held_lookup_failed');
    expect(out).not.toContain('REACHED-MERGEABLE');
  });

  it('reaches the same hold in dry run, so a shadow reports the real verdict', () => {
    const out = mergeAttempt(prJson({ files: ['packages/core/src/a.ts'] }), { CICD_DRY_RUN: 'true' });
    expect(last(out)).toBe('rc=1 signal=missing result=held_awaiting_review');
    expect(out).not.toContain('DRY RUN: no hold is in force');
  });

  it('leaves an ungated PR to the ordinary merge path', () => {
    const out = mergeAttempt(prJson({ files: ['README.md'] }));
    expect(out).toContain('REACHED-MERGEABLE');
    expect(last(out)).toBe('rc=1 signal=none result=blocked');
  });

  it('is checked inside merge_pr, ahead of the dry-run guard', () => {
    const body = script.slice(script.indexOf('\nmerge_pr() {'), script.indexOf('\n}\n', script.indexOf('\nmerge_pr() {')));
    const signalIdx = body.indexOf('review_signal_status');
    expect(signalIdx).toBeGreaterThan(0);
    expect(signalIdx).toBeLessThan(body.indexOf('if [ "$CICD_DRY_RUN" = "true" ]'));
  });
});

describe('fixes on a gated PR', () => {
  const paid = ['LLM_USED_TIER=openrouter', `LLM_USED_MODEL=${JSON.stringify(PAID_MODEL)}`];

  it('are never applied', () => {
    const out = h.run({
      body: [...paid, 'REVIEW_GATED=true', 'if review_may_apply_fixes true; then echo APPLY; else echo SKIP; fi'].join('\n'),
    }).stdout;
    expect(last(out)).toBe('SKIP');
  });

  it('are still applied on an ungated PR (the gate adds nothing when off)', () => {
    const out = h.run({
      body: [...paid, 'REVIEW_GATED=false', 'if review_may_apply_fixes true; then echo APPLY; else echo SKIP; fi'].join('\n'),
    }).stdout;
    expect(last(out)).toBe('APPLY');
  });

  it('carry the run on to CI and the merge hold only when the gate is the sole reason', () => {
    const only = (eligible: string, extra: string[] = [], env: Record<string, string> = {}) =>
      last(
        h.run({
          body: [
            ...paid,
            ...extra,
            `if review_gate_only_blocks_fixes ${eligible}; then echo CARRY; else echo FINISH; fi`,
          ].join('\n'),
          env,
        }).stdout,
      );
    expect(only('true', ['REVIEW_GATED=true'])).toBe('CARRY');
    expect(only('true', ['REVIEW_GATED=false'])).toBe('FINISH');
    expect(only('false', ['REVIEW_GATED=true'])).toBe('FINISH');
    expect(only('true', ['REVIEW_GATED=true'], { CICD_DRY_RUN: 'true' })).toBe('FINISH');
    expect(only('true', ['REVIEW_GATED=true', 'LLM_USED_TIER=openrouter-free'])).toBe('FINISH');
  });

  it('report the gate, not the allowlist, as the reason', () => {
    const out = h.run({ body: [...paid, 'REVIEW_GATED=true', 'fix_skip_reason'].join('\n') }).stdout;
    expect(out).toContain('needs a second review');
    expect(out).not.toContain('allowlist');
  });

  it('are gated before the only apply_fixes call', () => {
    const carry = script.indexOf('if review_gate_only_blocks_fixes "$automerge_eligible"');
    expect(carry).toBeGreaterThan(0);
    expect(carry).toBeLessThan(script.indexOf('fix_count="$(apply_fixes "$json_fixes")"'));
  });
});

function finish(signal: string, result: string) {
  return h.run({
    body: [
      `COMMENT_FILE="${commentFile.split(path.sep).join('/')}"`,
      `REVIEW_SIGNAL=${JSON.stringify(signal)}`,
      'rc=0',
      `( finish "$(merge_refused_message)" ${result} 1 ) >/dev/null 2>&1 || rc=$?`,
      'echo "exit=$rc"',
      'cat "$COMMENT_FILE"',
    ].join('\n'),
    env: { CICD_REVIEW_SIGNAL_PATHS: GATED },
  }).stdout;
}

describe('the posted comment and the exit status', () => {
  it('keeps a PR waiting on a person green, and says what unblocks it', () => {
    const out = finish('missing', 'held_awaiting_review');
    expect(out).toContain('exit=0');
    expect(out).toContain('result: held_awaiting_review');
    expect(out).toContain('review_signal: missing');
    expect(out).toContain('Auto-merge waits for a review signal');
    expect(out).toContain('`reviewed` label');
    expect(out).toContain(GATED);
    expect(out).toContain('Not merged: this PR changes a path that needs a second review');
    expect(out).not.toContain('Action required');
  });

  it('turns a failed lookup red and says so', () => {
    const out = finish('lookup_failed', 'held_lookup_failed');
    expect(out).toContain('exit=1');
    expect(out).toContain('review_signal: lookup_failed');
    expect(out).toContain('review-signal check could not read this PR');
  });

  it('reports no signal hold on an ordinary run', () => {
    const out = finish('', 'merged');
    expect(out).toContain('review_signal: none');
    expect(out).not.toContain('review signal');
  });
});

describe('profiles', () => {
  forEachProfile((name, settings) => {
    it(`${name}: the hold is on exactly when the profile names gated paths`, () => {
      const r = h.run({
        body: 'review_signal_status',
        profile: name,
        env: { STUB_PR_JSON: prJson({ files: ['packages/core/src/a.ts'] }) },
      });
      const expected = settings.CICD_REVIEW_SIGNAL_PATHS ? 'missing' : 'not_needed';
      expect(last(r.stdout)).toBe(expected);
    });
  });

  it('promptci gates its scanner and CLI sources', () => {
    // Mirrors PromptCI's .cicd/config.env. Dropping it there without here (or the
    // reverse) makes this suite validate a configuration nobody runs.
    let seen = false;
    forEachProfile((name, settings) => {
      if (name !== 'promptci') return;
      seen = true;
      expect(settings.CICD_REVIEW_SIGNAL_PATHS).toBe(GATED);
    });
    expect(seen).toBe(true);
  });
});
