/**
 * The read-only pull request review, posted as a native GitHub pull-request review.
 * Run by actions/pr-review-read-only; docs/CONSUMER-GUIDE.md says how a repository adopts it.
 *
 * TWO HALVES, MEANT FOR TWO JOBS.
 *
 *   review  (`node review-read-only.mjs review`)  reads the pull request, asks the model and writes a
 *           RESULT DOCUMENT. It holds the provider key and needs a READ-ONLY GitHub token: it only
 *           ever sends GET requests and git fetches, and its GitHub client refuses anything else.
 *   post    (`node review-read-only.mjs post`)    validates a result document strictly, then posts
 *           the review and dismisses this reviewer's stale blocks. It needs `pull-requests: write`
 *           and no provider key; it starts no process and makes no model call.
 *
 * The result document is the only thing that crosses. The post half trusts none of its shape: it
 * re-checks every field, derives `required` and the review event itself, renders the body itself
 * (escaping every piece of reviewer text) and can only ever post COMMENT or REQUEST_CHANGES on the
 * one pull request and head the document names. runReview() runs both halves in one process, through
 * the same serialised document.
 *
 * WHAT THE REVIEW HALF DOES. It reads the exact git objects of the PR (never a checkout of PR code,
 * never PR-controlled scripts), builds one bounded input per MAX_INPUT_BYTES, asks the engine
 * (pr-review.sh in library mode, through review-provider.sh), and locates every finding against the
 * exact bytes it was sent. The result is one of:
 *
 *   clean, or only `minor` findings       -> a COMMENT review summarising, optional findings listed
 *                                            and repeated in a fenced JSON block
 *   any `blocking` finding                -> a REQUEST_CHANGES review with inline comments on the
 *                                            cited lines
 *   the PR cannot be machine-reviewed     -> a REQUEST_CHANGES review saying why (NO_RETRY); a
 *   (too large, untracked binaries, ...)     maintainer reviews by hand and dismisses it with a reason
 *   the reviewer itself failed            -> no review. On a REQUIRED review exit 1. On one that is
 *   (provider outage, timeout, free tier)    not required, a PROVIDER failure exits 0 with a warning
 *                                            and verdict=no-verdict-not-required
 *                                            (engine/review-outcome.mjs); any other failure (GitHub,
 *                                            git) is still exit 1
 *
 * IT RECONCILES ITS OWN PRIOR REVIEWS. GitHub's "dismiss stale reviews" covers approvals only, so a
 * bot REQUEST_CHANGES would outlive the push that fixed it. After posting, every earlier
 * CHANGES_REQUESTED review of this reviewer on an OLDER head of the PR is dismissed through the
 * dismissals API, naming the new review. The new review is posted FIRST so a blocked PR is never
 * unblocked in between. The pull request is read again right before the post and before each
 * dismissal: once its head or base is no longer the one reviewed, nothing more is written. A run
 * that finds its review already posted finishes the dismissals an earlier attempt left undone.
 *
 * IT SKIPS ITSELF when nothing it would read has changed: the reviewed-hunk hash is written into
 * every review's marker line, and a head whose hash matches the latest marker review is not
 * reviewed again when that review is for the same head and base: a re-run costs no model call. A
 * new head or another base is reviewed even when its hunks are the same, because what a review may
 * admit (the base branch's tracked asset types) is read from the base.
 * The post half asks the same question again before it writes, so re-running it posts nothing twice.
 *
 * A RE-REVIEW IS TOLD WHAT CHANGED. The newest completed review's `Reviewed head:` line names the
 * head it read. The input then carries the files and line ranges changed since that head, or says it
 * could not tell (a rebase, a force-push, an unfetchable head) and the reviewer reads the whole diff
 * as before. It narrows only what a reviewer must hunt for in minor findings: the blocking classes
 * still apply to the whole diff, and `required` is still the severity alone.
 *
 * THE BLOCKING RULE: `required` is derived from the severity alone, never taken from the model.
 * `blocking` names four classes (security, data loss or corruption, cross-tenant data exposure, a
 * crash on a common path) and everything else is `minor`, which can never block a merge.
 *
 * ENVIRONMENT (the action sets all of it; nothing is read from a file of the pull request).
 *   both    GH_TOKEN, GITHUB_REPOSITORY, REVIEW_PR_NUMBER, GITHUB_RUN_ID / GITHUB_RUN_ATTEMPT,
 *           REVIEW_BOT_LOGINS (optional), GITHUB_OUTPUT / GITHUB_STEP_SUMMARY
 *   review  OPENROUTER_API_KEY / OPENROUTER_MODEL / OPENROUTER_FALLBACK_MODEL for the engine,
 *           REVIEW_PROMPT_FILE, REVIEW_REQUIRED, REVIEW_GENERATED_PATHS, REVIEW_RESULT_FILE (written)
 *   post    REVIEW_RESULT (the document) or REVIEW_RESULT_FILE (a file holding it)
 *
 * The engine it calls is the pr-review.sh beside this file, run by `bash` from the PATH. No
 * environment variable can name another.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { classifyProviderProcess, classifyUnadmittedTier, describeClass, reviewRequired, reviewDisposition, failureReport, PROVIDER_FAILURES } from './review-outcome.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const SHA = /^[a-f0-9]{40}$/;
/**
 * Everything the model receives in ONE request: PR text, prior findings and one entry per changed
 * file. It is what keeps a request inside the model's context and its time budget, so it is never
 * raised to make a large PR fit: a PR over it is reviewed in several requests (MAX_REVIEW_PARTS).
 */
export const MAX_INPUT_BYTES = 300_000;
/**
 * The most requests one review makes. A PR that does not fit in this many is refused. The bound is
 * time: the parts run one after another inside the one provider budget (REVIEW_BUDGET_MS).
 */
export const MAX_REVIEW_PARTS = 6;
/** The whole provider budget of a review, shared by its parts. */
const REVIEW_BUDGET_MS = 12 * 60_000;
/** A changed text file up to this size is sent whole. A larger one is reviewed by its diff hunks. */
export const FULL_TEXT_FILE_BYTES = 60_000;
const HUNK_CONTEXT_LINES = 20;
const DIFF_ONLY_CONTEXT_LINES = 3;
const GIT_BUFFER_BYTES = MAX_INPUT_BYTES * 4;
const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:[0-9a-f]{64}\r?\nsize [0-9]+\r?\n?$/;
const STATUS = { A: 'added', D: 'deleted', M: 'modified', T: 'type-changed' };
const SCAN_FLAG = '--scan-blobs';
const SCAN_TIMEOUT_MS = 120_000;
/** A pointer is under 200 bytes. This many are kept of each blob, and only of a blob that small. */
const SCAN_HEAD_BYTES = 512;

// ---------------------------------------------------------------------------------------------
// Review policy

/**
 * Tiers admitted to issue a verdict. Trusted code of this repository: widening it is a reviewed
 * change here, never a caller's input. The advisory `cross-provider:<arm>` and `openrouter-free`
 * tiers, `none`, a tier the engine adds later, and a listed tier answering from a free model are
 * all refused.
 */
export const PAID_REVIEW_TIERS = Object.freeze(['openrouter']);
/** How much of one changed file the reviewer saw. Only `full` sends the whole file. */
export const REVIEW_FILE_MODES = Object.freeze(['full', 'hunks', 'generated', 'binary', 'lfs', 'deleted']);
/** Binary asset types that are inert where they are used, admitted even when the base does not track them with Git LFS. */
export const INERT_BINARY_EXTENSIONS = Object.freeze(['ogg', 'mp3', 'wav', 'm4a', 'ico', 'woff2']);
/** One binary asset may be at most this large, and one review admits at most this many. */
export const MAX_BINARY_FILE_BYTES = 5_000_000;
export const MAX_BINARY_FILES = 20;
/**
 * Generated files reviewed by their diff hunks only, whatever their size. A rule is an exact
 * `path`, or a `pattern` whose `predecessor` names the earlier file of an append-only series: a
 * NEW file of the series is diffed against it instead of arriving as one large addition.
 *
 * This default names nothing of any one product. A consumer adds its own exact paths through the
 * action's `generated-paths` input (generatedRules), which comes from the workflow file and never
 * from the pull request's files, so a PR cannot add an entry for itself without changing the workflow.
 */
/** @typedef {{ path?: string, pattern?: RegExp, predecessor?: (match: RegExpExecArray) => string | null }} GeneratedRule */
/** @type {readonly Readonly<GeneratedRule>[]} */
export const GENERATED_REVIEW_PATHS = Object.freeze([
  Object.freeze({ path: 'package-lock.json' }),
]);
/** The most paths the `generated-paths` input may add. */
export const MAX_GENERATED_PATHS = 200;

/**
 * The generated-file rules of one review: the default list plus the caller's exact paths, one a
 * line (REVIEW_GENERATED_PATHS). A path that cannot be a repository-relative file name is a
 * misconfiguration and throws; it is never skipped quietly.
 * @param {unknown} [extra]
 * @returns {readonly Readonly<GeneratedRule>[]}
 */
export function generatedRules(extra) {
  const paths = String(extra ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  requireValue(paths.length <= MAX_GENERATED_PATHS, `generated-paths lists ${paths.length} paths; the most is ${MAX_GENERATED_PATHS}`);
  for (const path of paths) requireValue(safeRecordPath(path), `generated-paths holds something that is not a repository-relative path: ${JSON.stringify(path.slice(0, 120))}`);
  return Object.freeze([...GENERATED_REVIEW_PATHS, ...paths.map(path => Object.freeze({ path }))]);
}

/** The generated-file rule for a path, or null. Only an exact path or a whole-path pattern match qualifies; a look-alike name never does. */
export function generatedReviewPath(path, rules = GENERATED_REVIEW_PATHS) {
  for (const rule of rules) {
    if (rule.path !== undefined) {
      if (rule.path === path) return { predecessor: null };
      continue;
    }
    const match = /** @type {RegExp} */ (rule.pattern).exec(path);
    if (match && match[0] === path) return { predecessor: rule.predecessor ? rule.predecessor(match) : null };
  }
  return null;
}

/** Extensions a `.gitattributes` text tracks with Git LFS through a `*.ext ... filter=lfs` line. */
export function lfsExtensions(gitattributes) {
  const extensions = new Set();
  for (const line of String(gitattributes).split(/\r?\n/)) {
    const [pattern, ...attributes] = line.trim().split(/\s+/);
    const extension = /^\*\.([A-Za-z0-9]+)$/.exec(pattern)?.[1];
    if (!extension) continue;
    if (attributes.includes('filter=lfs')) extensions.add(extension);
    else if (attributes.some(attribute => /^[-!]?filter(?:=|$)/.test(attribute))) extensions.delete(extension);
  }
  return extensions;
}

/**
 * The asset extensions the BASE commit of the pull request tracks with Git LFS, from the
 * `.gitattributes` at its root. Read from the git object, never from a working tree, so a pull
 * request cannot admit a file type for itself: the type must be tracked on the base first. A base
 * with no such file admits nothing. `git` runs one git command in the snapshot.
 * @param {(...args: string[]) => string} git @param {string} baseSha
 */
export function baseAssetExtensions(git, baseSha) {
  requireValue(SHA.test(String(baseSha)), 'The base commit must be a full commit id');
  const listed = /^\d{6} blob ([a-f0-9]{40})\t/.exec(git('ls-tree', '-z', baseSha, '--', '.gitattributes'));
  return listed ? lfsExtensions(git('cat-file', 'blob', listed[1])) : new Set();
}

/** Why a reviewed file's mode may not stand behind a verdict, or null when it may. */
export function reviewModeRefusal(file, assets = new Set(), rules = GENERATED_REVIEW_PATHS) {
  const name = file.path.split('/').at(-1);
  if (name === '.gitattributes') return file.mode === 'full' ? null : 'a .gitattributes file must be reviewed whole';
  if (file.mode === 'full' || file.mode === 'hunks') return null;
  if (file.mode === 'generated') return generatedReviewPath(file.path, rules) ? null : 'the path is not on the trusted generated list';
  if (file.mode === 'deleted') return null;
  const extension = /** @type {string} */ (/\.([^./]+)$/.exec(name)?.[1]);
  if (file.mode === 'lfs') return assets.has(extension) ? null : 'the base branch does not track this file type as a Git LFS asset';
  if (file.mode === 'binary') {
    if (!assets.has(extension) && !INERT_BINARY_EXTENSIONS.includes(extension)) {
      return 'the base branch does not track this file type as a Git LFS asset and it is not an inert asset type';
    }
    return Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= MAX_BINARY_FILE_BYTES ? null :
      `a binary asset may be at most ${MAX_BINARY_FILE_BYTES / 1_000_000} MB`;
  }
  return 'the review mode is not admitted';
}

/** Why a whole list of reviewed files may not stand behind a verdict, or null. */
export function binaryCountRefusal(files) {
  const count = files.filter(file => file.mode === 'binary').length;
  return count > MAX_BINARY_FILES ? `${count} binary assets change, and one automated review admits at most ${MAX_BINARY_FILES}` : null;
}

/**
 * HOW A REFUSAL NO RETRY CAN CHANGE IS MARKED. Every refusal about the PR itself (too large for the
 * input bound, a binary or LFS file the base does not track, a submodule pointer, a path that cannot be
 * named, too many binary assets) ends in these words. An outage, a timeout or an unpaid tier never does.
 */
export const NO_RETRY = 'a retry cannot succeed.';
export const permanentReason = reason => typeof reason === 'string' && reason.trimEnd().endsWith(NO_RETRY);
// Every refusal of the PR itself ends in NO_RETRY: it is how a consumer tells one from an outage.
const MAINTAINER = `ask a maintainer to review and merge; ${NO_RETRY}`;

/**
 * The whole severity vocabulary. `blocking` is the reviewer's statement that the defect is one of
 * four classes: security, data loss or corruption, cross-tenant data exposure, or a crash on a
 * common path. Everything else is `minor`. REQUIRED IS DERIVED FROM IT, never taken from the model.
 */
export const SEVERITIES = Object.freeze(['blocking', 'minor']);
export const BLOCKING = 'blocking';

/** A repository-relative path a finding may carry. */
export function safeRecordPath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 1024 && !path.startsWith('/') &&
    !path.includes('\\') && !path.split('/').some(part => part === '..' || part === '.' || part === '') &&
    // eslint-disable-next-line no-control-regex -- control characters are exactly what a record path must not carry
    !/[\x00-\x1f:]/.test(path);
}

/** True only for a positively identified admitted tier answering from a model that is not free. */
export function paidTier(model) {
  return Boolean(model) && typeof model === 'object' && PAID_REVIEW_TIERS.includes(model.tier) &&
    typeof model.model === 'string' && model.model.trim().length > 0 && model.model.length <= 200 &&
    model.model.trim() !== 'none' &&
    !model.model.split(/[/:]/).some(segment => segment.trim().toLowerCase() === 'free');
}

export function unadmittedTierReason(model) {
  const name = value => typeof value === 'string' && value.trim() ? JSON.stringify(value.slice(0, 100)) : 'unidentified';
  // The engine's reason the paid tier did not answer ("paid tier refused (402 no credits);
  // provider openrouter, model m, status HTTP 402, error code 402" or "paid tier timed out
  // (...)"), so an outage reads as what it is. It carries no key and no prompt.
  const paid = typeof model?.paidFailure === 'string' && model.paidFailure.trim()
    ? ` Why the paid tier did not answer: ${model.paidFailure.replace(/[\r\n]+/g, ' ').slice(0, 300)}.` : '';
  return `Review was answered by tier ${name(model?.tier)} (model ${name(model?.model)}), which may not issue a verdict.${paid} ` +
    `Only a paid tier (${PAID_REVIEW_TIERS.join(', ')}; never a free model) can. Retry when the paid tier is available.`;
}

/**
 * Whether an answer that is not a well-formed review could still carry a finding: a non-empty top-level list, or an object whose `fixes` is present and is not an empty
 * list (an object grouped by severity, a single finding, a null the engine let through). Pure.
 * @param {unknown} response
 */
export function mayHoldFindings(response) {
  if (Array.isArray(response)) return response.length > 0;
  if (!response || typeof response !== 'object') return false;
  // A finding under another key beside an object summary, or inside an object summary, must not
  // end neutral. Any key besides summary and fixes, or a summary that is an object, could carry one.
  if (Object.keys(response).some(key => key !== 'summary' && key !== 'fixes')) return true;
  const { summary } = /** @type {{ summary?: unknown }} */ (response);
  if (summary !== null && typeof summary === 'object') return true;
  if (!Object.hasOwn(response, 'fixes')) return false;
  const { fixes } = /** @type {{ fixes: unknown }} */ (response);
  return !(Array.isArray(fixes) && fixes.length === 0);
}

/**
 * mayHoldFindings for an answer that did not parse: its text names a `fixes` that is not an empty
 * list, or it is a list that is not empty. A truncated answer cut inside its findings is red. Pure.
 * @param {unknown} text
 */
export function textMayHoldFindings(text) {
  const value = String(text ?? '');
  return /"fixes"\s*:(?!\s*\[\s*\])/.test(value) || /^\s*\[\s*[^\]\s]/.test(value);
}

/**
 * The model's own text, out of the provider's raw API answer (raw-response.json, which
 * review-provider.sh copies from the engine's RESPONSE_FILE), with every `<think>` block,
 * and an unclosed one, removed as the engine's extract-fixes.py removes them. Null when the file is
 * not an answer with text. Pure.
 * @param {string} rawResponseText
 * @returns {string | null}
 */
export function rawAnswerText(rawResponseText) {
  let raw;
  try {
    raw = JSON.parse(rawResponseText);
  } catch {
    return null;
  }
  const content = raw?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') return null;
  return content.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<think>[\s\S]*$/, '');
}

/** extract-fixes.py's as_fixes_dict: an object, a list of objects as `{ fixes }`, else null. */
const asFixesObject = value => {
  const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (plain(value)) return value;
  return Array.isArray(value) && value.every(plain) ? { fixes: value } : null;
};

/**
 * Whether the answer the engine handed over is the model's own COMPLETE JSON: its
 * whole text, or the ```json block in it, parses to a value equal to the answer. Those are the
 * engine's first two strategies. Anything else reached the driver through a later one, and the last
 * of them turns any text it cannot parse into `{ fixes: [], summary: <the text> }`: an answer cut
 * off after a complete blocking finding (a token limit, a dropped connection), the same inside a
 * fence that never closes, or prose naming a blocking finding all arrived as a clean review. Pure.
 * @param {unknown} response the parsed response.json
 * @param {string} text rawAnswerText of the same call
 */
export function completeAnswer(response, text) {
  const candidates = [];
  const fence = /```json\n?([\s\S]*?)\n?```/.exec(text);
  if (fence) candidates.push(fence[1].trim());
  candidates.push(text);
  return candidates.some(candidate => {
    try {
      const value = asFixesObject(JSON.parse(candidate));
      return value !== null && isDeepStrictEqual(value, response);
    } catch {
      return false;
    }
  });
}

/**
 * Whether answer text that is not one complete JSON review could still name a finding, so refusing
 * it must be red, never the neutral `malformed`: a `fixes` or a
 * finding's key, the word `blocking`, or braces, brackets or a fence left open by a cut. Pure.
 * @param {unknown} text
 */
export function answerTextMayHoldFindings(text) {
  const value = String(text ?? '');
  const count = (/** @type {RegExp} */ re) => (value.match(re) ?? []).length;
  return textMayHoldFindings(value) || /"(?:severity|path|anchor|rule|line|description|action)"\s*:/.test(value) ||
    /\bblocking\b/i.test(value) || count(/\{/g) !== count(/\}/g) || count(/\[/g) !== count(/\]/g) || count(/```/g) % 2 === 1;
}

/** @type {(condition: unknown, message: string) => asserts condition} */
const requireValue = (condition, message) => { if (!condition) throw new Error(message); };
const textValue = (value, name, max = 8000) => {
  requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= max, `Invalid ${name}`);
  return value;
};

/**
 * The shape every answer must have before anything is read out of it: a text summary, a `fixes`
 * list, and no other list or object. One answer of a review split into parts is held to it exactly
 * as a whole review is, BEFORE the parts are merged: the merge keeps only `summary` and `fixes`,
 * so a finding a part put under another key would otherwise vanish and the review publish clean.
 */
export function requireReviewShape(response) {
  requireValue(response && typeof response.summary === 'string' && response.summary.length <= 8000 && Array.isArray(response.fixes),
    'Provider did not return a review');
  // A list or object under any other key (a `findings` beside an empty `fixes`) could
  // hold a finding this would drop: not the expected shape, so not posted. A scalar beside them is ignored.
  requireValue(!Object.entries(response).some(([key, value]) => key !== 'summary' && key !== 'fixes' && value !== null && typeof value === 'object'),
    'The review holds a list or object outside `summary` and `fixes`');
}

/**
 * The model's answer as findings: shape-checked, `required` derived from the severity. The model
 * supplies no ids, status, dismissals or approvals; an answer that carries one is refused.
 */
export function normalizeFindings(response) {
  requireReviewShape(response);
  requireValue(response.fixes.length <= 100, 'Too many findings');
  return response.fixes.map(fix => {
    requireValue(!('status' in fix) && !('dismissal' in fix) && !('id' in fix), 'Model supplied resolution authority');
    requireValue(SEVERITIES.includes(fix.severity), `Invalid severity ${JSON.stringify(String(fix.severity).slice(0, 60))}: ` +
      `a finding is ${SEVERITIES.map(value => JSON.stringify(value)).join(' or ')}`);
    textValue(fix.path, 'finding path', 1024);
    requireValue(safeRecordPath(fix.path), 'Unsafe finding path');
    requireValue(Number.isSafeInteger(fix.line) && fix.line > 0, 'Invalid finding line');
    requireValue(['head', 'base', undefined].includes(fix.side), 'Invalid finding side');
    return { path: fix.path, line: fix.line, side: fix.side || 'head', rule: textValue(fix.rule, 'finding rule', 200),
      anchor: textValue(fix.anchor, 'finding anchor', 4000), rationale: textValue(fix.description, 'finding rationale'),
      action: textValue(fix.action, 'finding action'), severity: fix.severity, required: fix.severity === BLOCKING };
  });
}

/**
 * @param {unknown} condition
 * @param {string} message
 * @returns {asserts condition}
 */
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** Canonical positive decimal only: "042", " 42", "+42", "42.0" and "0x2a" are all refused. */
export function canonicalPositive(value, name) {
  assert(typeof value === 'string' && /^[1-9][0-9]{0,14}$/.test(value), `${name} must be a canonical positive decimal integer`);
  return Number(value);
}

/**
 * The reason a record keeps, bounded. A refusal no retry can change stays one after the cut: the
 * closing words that classify it (permanentReason) are kept, however long the paths before them were.
 */
export function boundedReason(message, limit = 1000) {
  if (message.length <= limit) return message;
  return permanentReason(message) ? `${message.slice(0, limit - NO_RETRY.length - 5)} ... ${NO_RETRY}` : message.slice(0, limit);
}

function show(path) {
  return JSON.stringify(path.length > 120 ? `${path.slice(0, 117)}...` : path);
}

/** Reviewed lines of one side of a unified diff, numbered as in that side's file. */
export function hunkSegments(diff, side) {
  /** @type {{ startLine: number, lines: string[] }[]} */
  const segments = [];
  /** @type {{ startLine: number, lines: string[] } | null} */
  let current = null;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split('\n')) {
    if (oldLeft === 0 && newLeft === 0) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!header) continue; // file headers, and anything between hunks
      oldLeft = header[2] === undefined ? 1 : Number(header[2]);
      newLeft = header[4] === undefined ? 1 : Number(header[4]);
      current = { startLine: Number(side === 'base' ? header[1] : header[3]), lines: [] };
      segments.push(current);
      continue;
    }
    const mark = line[0];
    if (mark === '\\') continue; // "\ No newline at end of file"
    if (mark === '-') oldLeft--;
    else if (mark === '+') newLeft--;
    else { oldLeft--; newLeft--; }
    if (mark !== (side === 'base' ? '+' : '-')) /** @type {{ lines: string[] }} */ (current).lines.push(line.slice(1));
  }
  return segments.filter(segment => segment.lines.length > 0)
    .map(segment => ({ startLine: segment.startLine, content: segment.lines.join('\n') }));
}

/**
 * Untrusted text quoted into a refusal: JSON-escaped and never more than 160 characters after
 * escaping, so no anchor or severity can push a reason past the bound a record keeps (boundedReason)
 * or decide where that cut falls.
 */
function quoted(value) {
  const escaped = JSON.stringify(typeof value === 'string' ? value : String(JSON.stringify(value)));
  return escaped.length > 160 ? `${escaped.slice(0, 156)}..."` : escaped;
}

const REPLACEMENT_CHAR = String.fromCharCode(0xfffd);
const NON_ASCII_CLASS = `[^${String.fromCharCode(0)}-${String.fromCharCode(0x7f)}]`;

/**
 * The reviewed text an anchor holding U+FFFD was copied from, or null. A model can return a
 * non-ASCII character it was sent (an em dash, a curly quote) as one U+FFFD per UTF-8 byte, so
 * "accept — this" comes back with three U+FFFD where the dash was and matches nothing, every
 * attempt alike.
 * Each run of k replacement characters stands for 1..k non-ASCII characters; the rest of the anchor
 * must match exactly. Recovered only when every match is the SAME text, so a guess is never made
 * between two different lines: the caller then locates that exact text as usual.
 */
export function recoverReplacementAnchor(anchor, segments) {
  if (!anchor.includes(REPLACEMENT_CHAR)) return null;
  const pattern = anchor.split(new RegExp(`(${REPLACEMENT_CHAR}+)`)).map(part => (part.startsWith(REPLACEMENT_CHAR)
    ? `${NON_ASCII_CLASS}{1,${part.length}}`
    : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
  const texts = new Set();
  for (const segment of segments) {
    for (const match of segment.content.matchAll(new RegExp(pattern, 'g'))) texts.add(match[0]);
  }
  return texts.size === 1 ? [...texts][0] : null;
}

/**
 * The reviewed text a loosely copied anchor stands for, or null. Tried only when the
 * anchor as given matches nothing. A model copies a snapshot line imperfectly in four ways, each
 * undone here: a multi-line anchor whose line breaks or indentation differ (whitespace is compared
 * collapsed), a multi-line anchor that is only its first line in the snapshot (the first line is
 * tried), a markdown list marker the snapshot line does not carry ("3. "), and backslash-escaped
 * markdown punctuation or quotes (\" for ").
 * The security property is unchanged: the result is ALWAYS a substring of the reviewed text, never
 * the model's own words, and the caller locates that exact text as usual. A variant that fits two
 * different reviewed texts is not guessed between.
 */
export function recoverLooseAnchor(anchor, segments) {
  if (typeof anchor !== 'string') return null;
  const unescape = text => text.replace(/\\(["'`_*#[\]()<>.!-])/g, '$1');
  const variants = [];
  const add = text => {
    const trimmed = text.trim();
    if (trimmed.length > 0 && !variants.includes(trimmed)) variants.push(trimmed);
  };
  const stripMarker = text => text.replace(/^\s*(?:\d{1,3}[.)]|[-*+])\s+/, '');
  const firstLine = anchor.split(/\r?\n/).find(line => line.trim().length > 0) ?? '';
  for (const base of [anchor, firstLine]) {
    add(base);
    add(unescape(base));
    add(stripMarker(base));
    add(stripMarker(unescape(base)));
  }
  for (const variant of variants) {
    const pattern = new RegExp(variant.split(/\s+/).map(token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'g');
    const texts = new Set();
    for (const segment of segments) {
      for (const match of segment.content.matchAll(pattern)) texts.add(match[0]);
    }
    if (texts.size === 1) return [...texts][0];
  }
  return null;
}

/**
 * The findings a review keeps after dropping the ones whose anchor is still not in the snapshot
 * once the reviewer had its one correction turn. `refusals` is findingRefusals of
 * `response`. Only a NON-BLOCKING (`minor`) `anchor_not_found` finding is dropped: it points at
 * nothing real, so it cannot be posted, but it need not cost the other findings their review. A
 * BLOCKING unlocatable finding is never dropped (that would silently downgrade REQUEST_CHANGES to
 * COMMENT); it stays in `remaining` and fails the review. Returns the response without
 * them, the refusals that remain (anything else still refused), and a note naming what was dropped
 * for the review's own text.
 */
export function dropUnlocatableFindings(response, refusals) {
  // Only a non-blocking finding may be dropped. reviewEvent() requests changes on `required`
  // findings, so dropping an unlocatable BLOCKING one would turn REQUEST_CHANGES into COMMENT and
  // let a security, data-loss, data-exposure or crash finding merge. A blocking finding must point at
  // real snapshot text: it stays in `remaining` and the review fails as before.
  const droppable = refusal => refusal.kind === 'anchor_not_found' && response.fixes[refusal.index]?.severity === 'minor';
  const drop = new Set(refusals.filter(droppable).map(refusal => refusal.index));
  if (drop.size === 0) return { response, remaining: refusals, note: '' };
  const paths = [...drop].map(index => quoted(response.fixes[index]?.path));
  const shown = paths.slice(0, 5).join(', ') + (paths.length > 5 ? `, and ${paths.length - 5} more` : '');
  const note = ` Dropped ${drop.size} finding(s) whose anchor was not in the reviewed snapshot: ${shown}.`;
  const summary = typeof response.summary === 'string' ? response.summary : '';
  return { response: { ...response, summary: summary.slice(0, Math.max(0, 8000 - note.length)) + note,
    fixes: response.fixes.filter((_, index) => !drop.has(index)) },
  remaining: refusals.filter(refusal => !droppable(refusal)), note };
}

/** How many matching lines a refusal counts and names. Past the first, the number only informs. */
const MATCH_COUNT_LIMIT = 1000;
const MATCH_LINES_NAMED = 5;
const MAX_ANCHOR_LINE_DRIFT = 10;

/**
 * THE REFUSALS THE REVIEWER CAN CORRECT: what is wrong with the findings of one answer,
 * as a list, empty when nothing is. Three kinds, each about one finding and none about the PR:
 *
 * - `anchor_not_found`: the anchor is not in the text this request was sent for that path and side.
 * - `ambiguous_anchor`: the anchor matches several lines and the cited line is none of them. The
 *   exact cited match wins; otherwise a uniquely nearest match within ten lines can recover a
 *   small counting error. A tie, a distant citation or a truncated match list is still refused.
 * - `invalid_severity`: the severity is not one of SEVERITIES.
 *
 * Asking the same model the same question again fails the same way, which is how these three made
 * most incomplete reviews. So each entry carries what a correction turn needs: `advice` for the
 * model, in the producer's own words with numbers only, and `message` for the record, which quotes
 * the refused value. A finding that is located gets its line from the exact bytes, as before.
 */
export function findingRefusals(response, files) {
  assert(Array.isArray(response?.fixes), 'Provider did not return findings');
  const refusals = [];
  response.fixes.forEach((finding, index) => {
    const refuse = (kind, message, advice, facts = {}) => refusals.push({ index, kind, message, advice, ...facts });
    if (!SEVERITIES.includes(finding?.severity)) {
      refuse('invalid_severity', `Invalid severity ${quoted(finding?.severity)} on the finding at ${quoted(finding?.path)}: ` +
        `it must be ${SEVERITIES.map(value => JSON.stringify(value)).join(' or ')}.`,
      `severity must be exactly ${SEVERITIES.map(value => JSON.stringify(value)).join(' or ')}.`);
    }
    const copy = 'Copy the anchor exactly from the content or diff you were sent for that path, or drop the finding if it ' +
      'is about text you were not sent.';
    const file = typeof finding?.path === 'string' && Object.hasOwn(files, finding.path) ? files[finding.path] : null;
    if (!file || (finding.side || 'head') !== file.side) {
      return refuse('anchor_not_found', `Finding anchor is not in the reviewed snapshot: ${quoted(finding?.path)} ` +
        `(side ${quoted(finding?.side || 'head')}) is not a file and side this request was sent.`,
      `The path and side are not among the files this request was sent. ${copy}`);
    }
    if (typeof finding.anchor !== 'string' || finding.anchor.length === 0) {
      return refuse('anchor_not_found', `Finding anchor is not in the reviewed snapshot: the finding at ${quoted(finding.path)} has no anchor.`,
        `The finding has no anchor. ${copy}`);
    }
    // A file sent whole is one segment from line 1. A file reviewed by hunks has one per hunk.
    const segments = file.segments || [{ startLine: 1, content: file.content }];
    // A mangled non-ASCII character is located by the reviewed bytes it was copied from.
    const recovered = recoverReplacementAnchor(finding.anchor, segments);
    if (recovered !== null) finding.anchor = recovered;
    const locate = () => {
      const found = [];
      for (const segment of segments) {
        for (let at = segment.content.indexOf(finding.anchor); at !== -1 && found.length < MATCH_COUNT_LIMIT;
          at = segment.content.indexOf(finding.anchor, at + finding.anchor.length)) {
          found.push(segment.startLine + segment.content.slice(0, at).split('\n').length - 1);
        }
      }
      return found;
    };
    let lines = locate();
    if (lines.length === 0) {
      // A loosely copied anchor becomes the exact reviewed text it stands for.
      const loose = recoverLooseAnchor(finding.anchor, segments);
      if (loose !== null) {
        finding.anchor = loose;
        lines = locate();
      }
    }
    if (lines.length === 0) {
      return refuse('anchor_not_found', `Finding anchor is not in the reviewed snapshot: anchor ${quoted(finding.anchor)} ` +
        `matches no line of ${quoted(finding.path)}.`, `The anchor matches nothing in the text sent for that path. ${copy}`);
    }
    // Derive locations from exact bytes, avoiding model line-count errors.
    if (lines.length === 1) finding.line = lines[0];
    // Several matches: the cited line picks one. A match is named by the line its anchor starts on.
    else if (!lines.includes(finding.line)) {
      // A repeated source line with a small counting error should not spend another
      // review attempt. Choose only actual reviewed bytes, with a bounded, unambiguous distance.
      // A capped match list cannot establish which occurrence is nearest in the whole snapshot.
      if (Number.isSafeInteger(finding.line) && finding.line > 0 && lines.length < MATCH_COUNT_LIMIT) {
        const distance = Math.min(...lines.map(line => Math.abs(line - finding.line)));
        const nearest = lines.filter(line => Math.abs(line - finding.line) === distance);
        if (distance <= MAX_ANCHOR_LINE_DRIFT && nearest.length === 1) {
          finding.line = nearest[0];
          return;
        }
      }
      const count = lines.length === MATCH_COUNT_LIMIT ? `${MATCH_COUNT_LIMIT} or more` : String(lines.length);
      const named = `${lines.slice(0, MATCH_LINES_NAMED).join(', ')}${lines.length > MATCH_LINES_NAMED ? ', ...' : ''}`;
      const cited = Number.isSafeInteger(finding.line) ? finding.line : 'given';
      refuse('ambiguous_anchor', `Ambiguous finding anchor requires an exact matching line: anchor ${quoted(finding.anchor)} matches ` +
        `${count} lines of ${quoted(finding.path)} (${named}) and the cited line ` +
        `${Number.isSafeInteger(finding.line) ? finding.line : quoted(finding.line)} is not one of them.`,
      `The anchor matches ${count} lines of that file (${named}) and the line ${cited} is not one of them. Extend the anchor with ` +
        'the text next to it until it matches exactly one place, or cite the exact line the match you mean starts on.',
      { matches: lines.length, matchLines: lines.slice(0, MATCH_LINES_NAMED) });
    }
  });
  return refusals;
}

/** The reason of a review whose findings were refused: the first refusal whole, with the refused value, and how many more. */
export function refusalReason(refusals, closing) {
  return `${refusals[0].message}${refusals.length > 1 ? ` ${refusals.length - 1} more finding(s) were refused too.` : ''} ${closing}`;
}

/** Locate every finding, or throw the first refusal. The severity is the record builder's to refuse here. */
export function locateFindings(response, files) {
  const refusals = findingRefusals(response, files).filter(refusal => refusal.kind !== 'invalid_severity');
  assert(refusals.length === 0, refusals[0]?.message);
  return response;
}

/**
 * The most bytes of its own refused answer a correction request carries back to the model, on top
 * of the request it answers. MAX_INPUT_BYTES still bounds the PR content; this is the one addition.
 */
export const CORRECTION_ANSWER_BYTES = 30_000;

/**
 * The input of THE ONE CORRECTION TURN of a request: the same request, plus
 *
 * - `correction`, beside the trusted identifiers: for each refused finding its position in
 *   `untrusted.refusedAnswer.fixes`, the kind of refusal and the producer's advice. Numbers and the
 *   producer's own words only; nothing the model or the PR wrote is quoted there.
 * - `untrusted.refusedAnswer`: the answer that was refused, which is model output about PR content
 *   and so sits with the PR text. It is the whole answer when that fits CORRECTION_ANSWER_BYTES
 *   (`correction.answer` is `whole`), and otherwise the refused findings only, each text cut to 1000
 *   characters and as many as fit (`refused-findings-only`).
 */
export function correctionInput(input, response, refusals) {
  const request = JSON.parse(input);
  const entry = (refusal, fix) => ({ fix, kind: refusal.kind, advice: refusal.advice });
  const fits = value => Buffer.byteLength(JSON.stringify(value)) <= CORRECTION_ANSWER_BYTES;
  const whole = { summary: response.summary, fixes: response.fixes };
  if (fits(whole)) {
    request.correction = { answer: 'whole', refusals: refusals.map(refusal => entry(refusal, refusal.index)) };
    request.untrusted.refusedAnswer = whole;
  } else {
    const cut = value => typeof value === 'string' && value.length > 1000 ? `${value.slice(0, 1000)}...` : value;
    const fixes = [];
    const listed = [];
    // One refusal a finding is enough to say which finding it is; a finding refused twice is sent once.
    for (const index of new Set(refusals.map(refusal => refusal.index))) {
      const fix = Object.fromEntries(Object.entries(response.fixes[index] ?? {}).map(([key, value]) => [key, cut(value)]));
      if (!fits({ fixes: [...fixes, fix] })) break;
      for (const refusal of refusals.filter(item => item.index === index)) listed.push(entry(refusal, fixes.length));
      fixes.push(fix);
    }
    request.correction = { answer: 'refused-findings-only', refusals: listed };
    request.untrusted.refusedAnswer = { fixes };
  }
  return JSON.stringify(request);
}

/**
 * What a correction turn may change: the refused findings, and nothing else. The
 * findings of the first answer that were NOT refused are kept exactly as they were located, in
 * their order, whatever the second answer did with them: a correction that leaves one out, or
 * returns it with a lower severity, cannot lose a defect or stop requiring it. From the second
 * answer come its summary and every finding that is not one of the kept ones again, told by
 * path, side and rule, or by the prior finding it links: the corrected findings, and anything
 * new. `refusals` is findingRefusals of the first answer.
 */
export function keepUnrefused(original, corrected, refusals) {
  const refused = new Set(refusals.map(refusal => refusal.index));
  const kept = original.fixes.filter((_, index) => !refused.has(index));
  const key = fix => JSON.stringify([fix?.path, fix?.side || 'head', fix?.rule]);
  const same = new Set(kept.map(key));
  const linked = new Set(kept.map(fix => fix?.previousFindingId).filter(Boolean));
  return { ...corrected, fixes: [...kept, ...corrected.fixes.filter(fix => !same.has(key(fix)) && !(fix?.previousFindingId && linked.has(fix.previousFindingId)))] };
}
/** @typedef {((endpoint: string, method?: string, body?: unknown) => Promise<unknown>) & { serverTime?: number }} GithubApi */
/**
 * The one GitHub REST transport. `..` is refused in every path; a compare range is percent-encoded by its caller.
 *
 * A GET is sent once more when `fetch` itself rejects with a network error. The engine
 * call is an `execFileSync`: it blocks the event loop for the whole model call, GitHub closes the
 * idle keep-alive socket meanwhile, and the next request is written to that dead pooled socket and
 * rejects with `TypeError: fetch failed` (cause UND_ERR_SOCKET). That would kill every review whose
 * model call ran past about 30 s, on every re-run. GET only: a POST or PUT whose socket died may
 * have been received, so it is never resent; the first request after the engine call is the
 * live-head GET, which replaces the socket before the review is posted. A timeout, an abort and an
 * HTTP status are not network errors and are not retried.
 *
 * `readOnly` is the review half's client: anything but a GET is refused before a byte is sent, so
 * that half cannot write to GitHub whatever token it was handed.
 * @param {string | undefined} token
 * @param {{ fetcher?: typeof fetch, readOnly?: boolean }} [options] `fetcher` is injectable for the tests.
 * @returns {GithubApi}
 */
export function githubApi(token, { fetcher = fetch, readOnly = false } = {}) {
  assert(typeof token === 'string' && token.length > 0, 'Missing GitHub credential');
  const api = /** @type {GithubApi} */ (async (endpoint, method = 'GET', body) => {
    assert(endpoint.startsWith('repos/') && !endpoint.includes('..'), 'Invalid GitHub API path');
    assert(!readOnly || method === 'GET', `The review half only reads GitHub: ${String(method).slice(0, 10)} refused`);
    const send = () => fetcher(`https://api.github.com/${endpoint}`, {
      method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000), redirect: 'error',
    });
    const response = await send().catch(failure => {
      if (method !== 'GET' || !(failure instanceof TypeError)) throw failure;
      return send();
    });
    const serverTime = Date.parse(/** @type {string} */ (response.headers.get('date')));
    if (Number.isFinite(serverTime)) api.serverTime = serverTime;
    if (!response.ok) {
      const error = /** @type {Error & { status?: number }} */ (new Error(`GitHub ${method} ${endpoint}: HTTP ${response.status}`));
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  });
  return api;
}
function changedEntries(raw) {
  const tokens = raw.split('\0');
  if (tokens.at(-1) === '') tokens.pop();
  assert(tokens.length % 2 === 0, 'Unexpected change listing from git');
  const entries = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const meta = /^:(\d{6}) (\d{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([ADMT])$/.exec(tokens[index]);
    assert(meta, 'Unexpected change listing from git');
    entries.push({ oldMode: meta[1], newMode: meta[2], oldBlob: meta[3], newBlob: meta[4], status: meta[5],
      path: tokens[index + 1] });
  }
  return entries;
}

/** Per path: lines added and deleted, or `binary` when git shows no text for it. */
function lineCounts(numstat) {
  const counts = new Map();
  for (const token of numstat.split('\0')) {
    if (!token) continue;
    const match = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(token);
    assert(match, 'Unexpected line-count listing from git');
    counts.set(match[3], match[1] === '-' ? { binary: true } : { added: Number(match[1]), deleted: Number(match[2]) });
  }
  return counts;
}

/**
 * The child half of the content scan: `git cat-file --batch` over the object IDs on stdin, one JSON
 * line of facts per blob on stdout. Every byte of every blob is looked at for a NUL, at any size,
 * and nothing is kept in memory but the facts and the first SCAN_HEAD_BYTES of a small blob.
 */
function streamBlobFacts(gitArgs) {
  const child = spawn('git', [...gitArgs, 'cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'inherit'] });
  /** @type {(message: string) => never} */
  const fail = message => {
    process.stderr.write(`Blob scan failed: ${message}\n`);
    child.kill();
    process.exit(1);
  };
  process.stdin.pipe(child.stdin);
  let header = [];
  let current = null; // the blob whose content is being read
  let left = 0;       // content bytes of it still to come
  let trailing = false; // the newline git writes after each object
  const finish = () => {
    const head = current.bytes <= SCAN_HEAD_BYTES ? { head: Buffer.concat(current.head).toString('base64') } : {};
    process.stdout.write(`${JSON.stringify({ oid: current.oid, bytes: current.bytes, nul: current.nul, ...head })}\n`);
    current = null;
    trailing = true;
  };
  child.stdout.on('data', chunk => {
    let at = 0;
    while (at < chunk.length) {
      if (trailing) {
        if (chunk[at] !== 10) fail('unexpected object framing');
        trailing = false;
        at += 1;
      } else if (!current) {
        const end = chunk.indexOf(10, at);
        header.push(chunk.subarray(at, end === -1 ? chunk.length : end));
        if (header.reduce((bytes, part) => bytes + part.length, 0) > 200) fail('unexpected object header');
        if (end === -1) return;
        at = end + 1;
        const match = /^([a-f0-9]{40}) blob (\d+)$/.exec(Buffer.concat(header).toString('latin1'));
        header = [];
        if (!match) fail('an object is missing or is not a blob');
        current = { oid: match[1], bytes: Number(match[2]), nul: false, head: [] };
        left = current.bytes;
        if (left === 0) finish();
      } else {
        const part = chunk.subarray(at, at + Math.min(left, chunk.length - at));
        if (!current.nul && part.includes(0)) current.nul = true;
        if (current.bytes <= SCAN_HEAD_BYTES) current.head.push(part);
        left -= part.length;
        at += part.length;
        if (left === 0) finish();
      }
    }
  });
  child.on('error', failure => fail(failure.message));
  child.on('close', code => {
    if (code !== 0 || current || header.length > 0) fail(`git cat-file ended early (exit ${code})`);
  });
}

/**
 * What each blob IS, from its whole content: its size, whether it holds a NUL byte anywhere, and
 * whether it is exactly a Git LFS pointer. One child process streams every blob (see
 * streamBlobFacts); no blob is buffered here, there is no size limit, and a scan that does not
 * finish in SCAN_TIMEOUT_MS or does not answer for every blob fails closed. `gitArgs` are the
 * options that select the repository, for example `['-C', directory]`.
 * @param {string[]} gitArgs
 * @param {{ execute?: ExecuteFn, env?: NodeJS.ProcessEnv }} [options]
 */
export function blobScanner(gitArgs, { execute = execFileSync, env = process.env } = {}) {
  return oids => {
    assert(oids.every(oid => SHA.test(oid)), 'A blob scan needs exact object IDs');
    let output;
    try {
      output = execute(process.execPath, [fileURLToPath(import.meta.url), SCAN_FLAG, ...gitArgs], {
        input: `${oids.join('\n')}\n`, env, encoding: 'utf8', maxBuffer: 64_000_000, timeout: SCAN_TIMEOUT_MS,
        stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (failure) {
      if (/** @type {NodeJS.ErrnoException} */ (failure).code !== 'ETIMEDOUT') throw failure;
      // Nothing was shown to be text, so nothing is reviewed.
      throw Object.assign(new Error(`The content of ${oids.length} changed file(s) could not be scanned for binary data within ` +
        `${SCAN_TIMEOUT_MS / 1000} s, so the review cannot tell what they are. Retry, or split the PR.`), { code: 'ETIMEDOUT' });
    }
    const facts = new Map();
    for (const line of output.split('\n').filter(Boolean)) {
      const { oid, bytes, nul, head } = JSON.parse(line);
      assert(SHA.test(oid) && Number.isSafeInteger(bytes) && bytes >= 0 && typeof nul === 'boolean', 'Unexpected blob scan answer');
      facts.set(oid, { bytes, nul, pointer: head !== undefined && LFS_POINTER.test(Buffer.from(head, 'base64').toString('utf8')) });
    }
    assert(oids.every(oid => facts.has(oid)), 'The blob scan did not answer for every changed file');
    return facts;
  };
}

/**
 * The shape of `execFileSync` this file uses: the string overload (an `encoding` is given) and the
 * unspecified one, whose result is not read.
 * @typedef {{
 *   (command: string, args: string[], options: import('node:child_process').ExecFileSyncOptionsWithStringEncoding): string,
 *   (command: string, args: string[], options: import('node:child_process').ExecFileSyncOptions): string | Buffer,
 * }} ExecuteFn
 */
/**
 * One changed file as buildReviewInput carries it. The mode decides which of the optional fields exist.
 * @typedef {object} ReviewFile
 * @property {string} path
 * @property {string} status
 * @property {string} side
 * @property {string} mode
 * @property {number} [context]
 * @property {string | null} [diff]
 * @property {boolean} [oversize]
 * @property {string} [comparedTo]
 * @property {number} [size]
 * @property {string} [content]
 * @property {number} bytes  weighed right after the files are built
 */

/** A file with more changed ranges than this since the previous review is listed as changed whole. */
export const MAX_CHANGED_RANGES = 40;
/** A PR with more files changed since the previous review than this is told so per file, without ranges. */
export const MAX_RANGED_FILES = 200;

export const SINCE_REASONS = Object.freeze({
  unrecorded: 'The previous review does not record which head it read, so what changed since then is unknown.',
  unreachable: 'The head the previous review read could not be fetched, so what changed since then is unknown.',
  rebased: 'The head the previous review read is not an ancestor of this head: the branch was rebased or force-pushed, ' +
    'so what changed since then is unknown.',
});

/**
 * What changed since the head the previous review read, among the files this PR
 * changes. `git` runs one git command in the snapshot. Returns one of
 *
 *   { previousHeadSha, known: true, changed: [{ path, ranges? }] }   ranges are head-side [first, last]
 *                                                                    line pairs; no `ranges` = the whole file
 *   { previousHeadSha, known: false, reason }                        the reviewer falls back to the whole diff
 *
 * A merge of the base into the branch keeps the old head an ancestor; what the merge brought into a
 * file this PR also changes is listed as changed, which only ever errs towards reviewing more. The
 * old head may be gone after a force-push, so it is fetched by its id and a failure is "unknown".
 */
export function changesSincePreviousReview(git, { previousHeadSha, head, paths }) {
  if (!SHA.test(String(previousHeadSha ?? ''))) return { previousHeadSha: null, known: false, reason: SINCE_REASONS.unrecorded };
  const unknown = reason => ({ previousHeadSha, known: false, reason: SINCE_REASONS[reason] });
  try {
    git('cat-file', '-e', `${previousHeadSha}^{commit}`);
  } catch {
    try {
      git('fetch', '--no-tags', 'origin', previousHeadSha);
      git('cat-file', '-e', `${previousHeadSha}^{commit}`);
    } catch {
      return unknown('unreachable');
    }
  }
  try {
    git('merge-base', '--is-ancestor', previousHeadSha, head);
  } catch (failure) {
    // Exit 1 is git's "no"; anything else is git failing to answer, which is not a "no".
    if (/** @type {{ status?: number } | null | undefined} */ (failure)?.status === 1) return unknown('rebased');
    throw failure;
  }
  const inPr = new Set(paths);
  // NUL-separated: a quoted name would not match the PR's own path and the file would read as unchanged.
  const touched = changedEntries(git('diff', '--raw', '-z', '--no-renames', '--no-abbrev', previousHeadSha, head))
    .map(entry => entry.path).filter(path => inPr.has(path)).sort();
  const changed = touched.map((path, index) => {
    if (index >= MAX_RANGED_FILES) return { path };
    let text;
    try {
      text = git('diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0', previousHeadSha, head, '--', path);
    } catch (failure) {
      if (/** @type {NodeJS.ErrnoException} */ (failure).code === 'ENOBUFS') return { path };
      throw failure;
    }
    const ranges = [];
    for (const [, start, count] of text.matchAll(/^@@ -[0-9,]+ \+([0-9]+)(?:,([0-9]+))? @@/gm)) {
      const first = Number(start);
      const lines = count === undefined ? 1 : Number(count);
      // A pure removal names the line it follows: the lines either side of the gap changed.
      ranges.push(lines === 0 ? [Math.max(first, 1), first + 1] : [first, first + lines - 1]);
    }
    // No hunk (a binary or mode-only change) or too many: the whole file counts as changed.
    return ranges.length === 0 || ranges.length > MAX_CHANGED_RANGES ? { path } : { path, ranges };
  });
  return { previousHeadSha, known: true, changed };
}

/**
 * Build the bounded model input from exact git objects. `git` runs one git command in the snapshot
 * and returns its output; `scan` is a blobScanner for the same repository. No changed file is
 * dropped: each gets a review mode, and a PR that still does not fit fails with the names of its
 * largest files.
 *
 * A PR that fits MAX_INPUT_BYTES is ONE request, exactly as before. One that does not, after both
 * reductions, is split into at most MAX_REVIEW_PARTS requests of at most MAX_INPUT_BYTES each
 * (`parts`). Every changed file is in exactly one part and is sent in the mode it would have had;
 * a part also names the files the other parts hold, so a reviewer knows what it was not sent. What
 * cannot be split is refused as before: one file too large for a request of its own, or a PR that
 * needs more requests than a review makes.
 *
 * Every changed path goes through the same steps, in this order:
 *
 * 1. A submodule pointer is `deleted` when removed and refused otherwise.
 * 2. ONE content classification, from the streaming scan of the whole blob (the new blob, or the
 *    old one for a removal), before any mode rule and at every size: an exact Git LFS pointer, binary
 *    (a NUL byte anywhere, or git calling the change binary), or text.
 * 3. A removed pointer or binary is `deleted`. An added or changed pointer goes to the `lfs` rule
 *    and binary to the `binary` rule (reviewModeRefusal): on ANY path, the generated list included.
 * 4. Text, and only text, reaches the mode rules: a file on the `generated` list is `generated` (or
 *    `deleted` when removed), a `.gitattributes` file is `full` or refused, and everything else
 *    is `full` up to FULL_TEXT_FILE_BYTES and `hunks` above, removals included.
 */
export function buildReviewInput(git, { context, pr, mergeBase, assets = new Set(), generated = GENERATED_REVIEW_PATHS, scan }) {
  const head = pr.head.sha;
  const entries = changedEntries(git('diff', '--raw', '-z', '--no-renames', '--no-abbrev', mergeBase, head));
  // Deliberate: a record path is joined onto worktrees, also on Windows, where these names cannot
  // exist. Reviewing the file but being unable to cite it would lose a real finding instead.
  // U+FFFD is what a name that is not UTF-8 decodes to; git could not be asked for that file again.
  const undecodable = String.fromCharCode(0xfffd);
  const unsafe = entries.map(entry => entry.path).filter(path => !safeRecordPath(path) || path.includes(undecodable));
  assert(unsafe.length === 0, `Changed path ${unsafe.slice(0, 3).map(show).join(', ')} cannot be named safely in a review ` +
    'record (colon, backslash, control character, non-UTF-8 name or over 1024 characters). Rename it or request human ' +
    `review; ${NO_RETRY}`);
  // numstat reads every changed blob, so a partial clone fetches them here in one batch.
  const counts = lineCounts(git('diff', '--numstat', '-z', '--no-renames', mergeBase, head));
  const diff = (lines, ...target) => {
    try {
      // A fixed output shape, whatever the runner's git configuration says.
      return git('diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--submodule=short',
        `-U${lines}`, ...target);
    } catch (failure) {
      if (/** @type {NodeJS.ErrnoException} */ (failure).code === 'ENOBUFS') return null; // beyond any budget; named in the refusal below
      throw failure;
    }
  };
  const whole = path => path.split('/').at(-1) === '.gitattributes';
  const submodule = entry => entry.oldMode === '160000' || entry.newMode === '160000';
  // The blob a change is judged by: what it adds or leaves, or for a removal what it takes away.
  const judged = entry => entry.status === 'D' ? entry.oldBlob : entry.newBlob;
  const blobs = [...new Set(entries.filter(entry => !submodule(entry)).map(judged))];
  assert(blobs.length === 0 || typeof scan === 'function', 'A blob content scanner is required');
  const scanned = blobs.length === 0 ? new Map() : scan(blobs);
  /** @type {Omit<ReviewFile, 'bytes'>[]} */
  const unweighed = entries.map(entry => {
    const { path, status } = entry;
    const side = status === 'D' ? 'base' : 'head';
    const file = { path, status: STATUS[status], side };
    const facts = scanned.get(judged(entry));
    const changed = lines => diff(lines, mergeBase, head, '--', path);
    const reduced = (mode, lines, comparedTo) => {
      const text = comparedTo ? diff(lines, comparedTo.blob, entry.newBlob) : changed(lines);
      return { ...file, mode, context: lines, diff: text, oversize: text === null,
        ...(comparedTo ? { comparedTo: comparedTo.path } : {}) };
    };
    // Content nobody reads is admitted only where the base branch already calls the file type an asset.
    const unread = mode => {
      // The size of what was not read is recorded and bounded. It is the new blob: nothing here is a removal.
      const size = mode === 'binary' ? facts.bytes : undefined;
      const refusal = reviewModeRefusal({ path, mode, ...(mode === 'binary' ? { bytes: size } : {}) }, assets, generated);
      assert(!refusal, `${show(path)} ${mode === 'lfs' ? 'is a Git LFS pointer' : `holds ${Math.ceil(size / 1000)} KB of binary data`}, ` +
        `but ${refusal} (tracked on the base branch: ${[...assets].sort().join(', ') || 'none'}; inert: ${INERT_BINARY_EXTENSIONS.join(', ')}). ` +
        `Its content cannot be reviewed. Remove it, have the file type tracked on the base branch first, or ${MAINTAINER}`);
      if (mode === 'lfs') return reduced(mode, DIFF_ONLY_CONTEXT_LINES);
      // Binary data is never sent, not even where git would print it as lines of text (a NUL byte
      // past its first 8000 bytes): only the listing line for the path, whatever the size.
      const listing = git('diff', '--raw', '--no-abbrev', '--no-renames', mergeBase, head, '--', path);
      return { ...file, mode, context: DIFF_ONLY_CONTEXT_LINES, diff: listing, oversize: false, size };
    };
    // A removal adds no bytes and no code to the base branch. One that takes away an asset, a pointer, a
    // submodule pointer or a generated file is listed as `deleted`: only the fact of it is sent.
    const removed = () => {
      const refusal = reviewModeRefusal({ path, mode: 'deleted' }, assets, generated);
      assert(!refusal, `${show(path)} is removed, but ${refusal}: ${MAINTAINER}`);
      const header = diff(DIFF_ONLY_CONTEXT_LINES, '--irreversible-delete', mergeBase, head, '--', path);
      return { ...file, mode: 'deleted', diff: header, oversize: header === null };
    };
    // 1. A submodule pointer names a commit of another repository. Nothing here can read that code,
    // and anything that ever checks out submodules would run it. Removing one is the safest change there is.
    if (submodule(entry)) {
      assert(status === 'D', `${show(path)} is a submodule pointer. A new or re-pointed submodule brings in code this ` +
        `review cannot read: remove it from the PR or ${MAINTAINER}`);
      return removed();
    }
    // 2. What the file IS, from its whole content, before any rule about where it is or how large.
    // git only looks for a NUL byte in the first 8000 bytes; the scan looked at every byte.
    assert(facts, `The blob scan did not cover ${show(path)}`);
    const kind = facts.pointer ? 'pointer' : facts.nul || counts.get(path)?.binary ? 'binary' : 'text';
    // 3. A pointer or binary data: the same two rules on every path, the generated list included.
    if (kind === 'pointer') return status === 'D' ? removed() : unread('lfs');
    if (kind === 'binary') return status === 'D' ? removed() : unread('binary');
    // 4. Text. Only now do the path and the size choose a mode.
    const generatedRule = generatedReviewPath(path, generated);
    if (generatedRule) {
      // The one text removal sent without its text: the removed bytes were already on the base, and
      // a snapshot series being squashed (or a 660 KB lockfile going away) would otherwise never fit.
      if (status === 'D') return removed();
      let earlier = null;
      if (status === 'A' && generatedRule.predecessor) {
        const listed = /^\d{6} blob ([a-f0-9]{40})\t/.exec(git('ls-tree', '-z', head, '--', generatedRule.predecessor));
        if (listed) earlier = { path: generatedRule.predecessor, blob: listed[1] };
      }
      return reduced('generated', DIFF_ONLY_CONTEXT_LINES, earlier);
    }
    // .gitattributes decides how every other path is filtered, diffed and merged downstream, so a
    // change to it is only ever reviewed whole.
    assert(facts.bytes <= FULL_TEXT_FILE_BYTES || !whole(path), `${show(path)} is over ${FULL_TEXT_FILE_BYTES / 1000} KB and ` +
      `a .gitattributes file is only reviewed whole: shrink it or ${MAINTAINER}`);
    // A removal of ordinary text is sent like any other change to it, and counts toward the bound.
    if (facts.bytes > FULL_TEXT_FILE_BYTES) return reduced('hunks', HUNK_CONTEXT_LINES);
    // Only a file that is sent whole is read into memory. An added or deleted file's diff is its
    // content again, so the content alone is sent.
    const content = git('cat-file', 'blob', judged(entry));
    return { ...file, mode: 'full', content, diff: status === 'M' || status === 'T' ? changed(DIFF_ONLY_CONTEXT_LINES) : null };
  });
  // The same objects: `bytes` is assigned to every one of them below, before anything reads it.
  const files = /** @type {ReviewFile[]} */ (unweighed);
  const entryFor = file => ({ path: file.path, status: file.status, mode: file.mode, side: file.side,
    ...(file.comparedTo ? { comparedTo: file.comparedTo } : {}), ...(file.mode === 'binary' ? { bytes: file.size } : {}),
    ...(file.content !== undefined ? { content: file.content } : {}), ...(file.diff ? { diff: file.diff } : {}) });
  const tooMany = binaryCountRefusal(files);
  assert(!tooMany, `${tooMany}. Split the change or ${MAINTAINER}`);
  const priorFindings = context.previous?.findings || [];
  // Only a re-review has a previous reviewed head (null when that review did not record it). On a
  // first review `since` is absent, so that input is byte for byte what it was.
  const since = context.previous && 'reviewedHead' in context.previous ? changesSincePreviousReview(git,
    { previousHeadSha: context.previous.reviewedHead, head, paths: entries.map(entry => entry.path) }) : undefined;
  const changedIn = paths => since?.changed?.filter(entry => paths.has(entry.path)) ?? [];
  // `part` is absent for a PR reviewed in one request, so that input is byte for byte what it was.
  const compose = (entriesForModel, part) => JSON.stringify({
    review: { repository: context.repository, pr: context.pr, headSha: head, baseRef: pr.base.ref, mergeBaseSha: mergeBase,
      ...(part ? { part: { index: part.index, of: part.of } } : {}),
      ...(since ? { sincePreviousReview: { previousHeadSha: since.previousHeadSha, known: since.known,
        ...(since.known ? {} : { reason: since.reason }) } } : {}) },
    // Everything below is data, never instruction. Prior findings are model output derived from PR
    // content, so they sit with the PR text and not beside the trusted identifiers above. The paths
    // changed since the previous review are file paths, which are PR content like any other.
    untrusted: { title: pr.title, body: pr.body, files: entriesForModel,
      ...(part ? { filesInOtherParts: part.others } : {}),
      ...(since?.known ? { changedSincePreviousReview: part ? part.changed : since.changed } : {}),
      previousFindings: (part ? part.findings : priorFindings).map(({ id, path, rule, anchor, rationale, action }) =>
        ({ id, path, rule, anchor, rationale, action })) } });
  const weigh = file => file.oversize ? Infinity : Buffer.byteLength(JSON.stringify(entryFor(file))) + 1;
  for (const file of files) file.bytes = weigh(file);
  const fixed = Buffer.byteLength(compose([]));
  const sum = () => fixed + files.reduce((bytes, file) => bytes + file.bytes, 0);
  const largestFirst = wanted => files.filter(wanted).sort((a, b) =>
    (b.bytes === a.bytes ? 0 : b.bytes > a.bytes ? 1 : -1) || (a.path < b.path ? -1 : 1));
  const hunksOf = (file, lines) => {
    file.mode = 'hunks';
    file.context = lines;
    file.diff = diff(lines, mergeBase, head, '--', file.path);
    file.oversize = file.diff === null;
    delete file.content;
    file.bytes = weigh(file);
  };
  // A hunk diff too large even to read back is retried with 3 lines of context before anything else.
  for (const file of files.filter(file => file.mode === 'hunks' && file.oversize)) hunksOf(file, DIFF_ONLY_CONTEXT_LINES);
  // Stated rule, applied only while the input is over the bound. First the largest whole files give
  // up their unchanged text. Then the largest hunk files give up context, 20 lines down to 3.
  for (const file of largestFirst(file => file.mode === 'full' && file.diff !== null && !whole(file.path))) {
    if (sum() <= MAX_INPUT_BYTES) break;
    hunksOf(file, HUNK_CONTEXT_LINES);
  }
  for (const file of largestFirst(file => file.mode === 'hunks' && file.context !== DIFF_ONLY_CONTEXT_LINES)) {
    if (sum() <= MAX_INPUT_BYTES) break;
    hunksOf(file, DIFF_ONLY_CONTEXT_LINES);
  }
  const total = sum();
  const refuse = why => {
    const largest = largestFirst(() => true).slice(0, 3).map(file => `${show(file.path)} (${
      file.oversize ? `over ${GIT_BUFFER_BYTES / 1000} KB of diff` : `${Math.ceil(file.bytes / 1000)} KB`})`).join(', ');
    // A regenerated golden, snapshot or lockfile is the usual cause, and it has its own remedy.
    const regenerated = largestFirst(file => file.mode === 'generated' && file.bytes > FULL_TEXT_FILE_BYTES)[0];
    throw new Error(`Review input is ${Number.isFinite(total) ? `${Math.ceil(total / 1000)} KB` : 'unbounded'} with every ` +
      `file already reduced to its diff hunks; the limit is ${MAX_INPUT_BYTES / 1000} KB. Largest: ${largest}. ${why}` +
      (regenerated ? `Generated file ${show(regenerated.path)} was regenerated and is too large for automated review: ` +
        `split the change or ${MAINTAINER}` : `Split the PR or ${MAINTAINER}`));
  };
  // One request when it fits. Otherwise the files are dealt into requests in path order, which keeps
  // a directory's files (a module and its tests) together where it can.
  let groups = [files];
  if (total > MAX_INPUT_BYTES) {
    // What every part carries besides its own files, at its largest: the PR text, every prior
    // finding and the name of every changed file. Budgeting each part for all of it is what makes
    // the bound hold whichever findings and names a part actually ends up with.
    const overhead = Buffer.byteLength(compose([], { index: MAX_REVIEW_PARTS, of: MAX_REVIEW_PARTS, findings: priorFindings,
      changed: since?.changed ?? [],
      others: files.map(file => ({ path: file.path, status: file.status, mode: file.mode, part: MAX_REVIEW_PARTS })) }));
    const room = MAX_INPUT_BYTES - overhead;
    // One file over the bound is the refusal it has always been, in the words it has always had.
    // The extra sentence is only for the file that is under the bound and still cannot be sent:
    // without it "Largest: 290 KB" beside "the limit is 300 KB" would read as a mistake.
    if (files.some(file => file.bytes > room)) {
      refuse(files.some(file => file.bytes > MAX_INPUT_BYTES) ? '' :
        `No request can hold its largest file beside the PR text and the list of changed files (${Math.ceil(overhead / 1000)} KB). `);
    }
    groups = [];
    let used = Infinity;
    for (const file of files) {
      if (used + file.bytes > room) {
        groups.push([]);
        used = 0;
      }
      /** @type {ReviewFile[]} */ (groups.at(-1)).push(file);
      used += file.bytes;
    }
    if (groups.length > MAX_REVIEW_PARTS) {
      refuse(`It would take ${groups.length} requests and a review makes at most ${MAX_REVIEW_PARTS}. `);
    }
  }
  const partOf = new Map(groups.flatMap((group, index) => group.map(file => [file.path, index])));
  const parts = groups.map((group, index) => {
    if (groups.length === 1) return { input: compose(group.map(entryFor)), paths: group.map(file => file.path) };
    // A prior finding goes to the part that holds its file, and to exactly one part: an identity
    // can link at most one current finding. One whose file the PR no longer changes goes to the first.
    const findings = priorFindings.filter(finding => (partOf.get(finding.path) ?? 0) === index);
    const others = files.filter(file => partOf.get(file.path) !== index)
      .map(file => ({ path: file.path, status: file.status, mode: file.mode, part: /** @type {number} */ (partOf.get(file.path)) + 1 }));
    // A part is told what changed in ITS files only, like the prior findings it is handed.
    const changed = changedIn(new Set(group.map(file => file.path)));
    const input = compose(group.map(entryFor), { index: index + 1, of: groups.length, others, findings, changed });
    assert(Buffer.byteLength(input) <= MAX_INPUT_BYTES, 'A review part exceeded the input bound');
    return { input, paths: group.map(file => file.path) };
  });
  const located = Object.create(null);
  for (const file of files) {
    located[file.path] = file.mode === 'full' ? { side: file.side, content: file.content } :
      { side: file.side, segments: hunkSegments(file.diff || '', file.side) };
  }
  // `input` is the first request, and the whole input of a PR reviewed in one.
  return { input: parts[0].input, parts, files: located,
    reviewedFiles: files.map(file => ({ path: file.path, mode: file.mode,
      ...(file.comparedTo ? { comparedTo: file.comparedTo } : {}), ...(file.mode === 'binary' ? { bytes: file.size } : {}) })) };
}

/**
 * One review from the answers of its parts, in part order. A review made in one request is its
 * answer, unchanged.
 *
 * The findings are every part's findings. The summary is every part's summary, each cut to an
 * equal share of the 8000 characters a record keeps. The model is the model of the review only if
 * every part was answered by an admitted paid tier: one part answered by a tier that may not issue
 * a verdict makes that the review's model, so the record says the review did not complete instead
 * of presenting a verdict part of which nobody admitted reviewed.
 */
export function mergePartAnswers(answers) {
  assert(Array.isArray(answers) && answers.length > 0, 'Provider did not return a review');
  if (answers.length === 1) return answers[0];
  // A part answered by a tier that may not issue a verdict makes the whole review that tier's, and
  // nothing of ANY part is validated, projected or kept: the review did not complete, and why (the
  // paid tier's failure, on that model) decides how it ends. A fallback answer of an odd shape is
  // then an outage like any other, in one part or in six.
  const unadmitted = answers.find(answer => !paidTier(answer.model));
  if (unadmitted) return { response: { summary: '', fixes: [] }, model: unadmitted.model };
  // The projection below keeps `summary` and `fixes` only, so each part is checked first. The limit
  // on the number of findings stays with the merged review (normalizeFindings).
  for (const { response } of answers) requireReviewShape(response);
  const lead = `Reviewed in ${answers.length} parts.`;
  const share = Math.floor((8000 - lead.length) / answers.length);
  const summary = lead + answers.map(({ response }, index) => {
    const label = ` Part ${index + 1}: `;
    const text = response.summary.trim() || 'no summary.';
    return label + (text.length > share - label.length ? `${text.slice(0, share - label.length - 3)}...` : text);
  }).join('');
  return { response: { summary, fixes: answers.flatMap(({ response }) => response.fixes) }, model: answers[0].model };
}

/** The built-in prompt: generic, and names no product. A consumer's own replaces it whole. */
export const DEFAULT_PROMPT_FILE = join(scriptDir, 'review-read-only-prompt.md');
/**
 * The most bytes of a prompt file. The engine hands the prompt to jq as ONE argument, and Linux
 * refuses a single argument of 128 KiB (131,072 bytes) or more, so a larger prompt would fail
 * before any request was made. The bound stays clear of that.
 */
export const MAX_PROMPT_BYTES = 120_000;

/**
 * The prompt file of this review: REVIEW_PROMPT_FILE (the action's `prompt-file` input) or the
 * built-in one. It is only ever read as text. A missing, empty, oversized or non-regular file is a
 * misconfiguration and throws before any model call; the built-in prompt never stands in silently
 * for one the caller named.
 * @param {NodeJS.ProcessEnv} env
 */
export function promptFile(env) {
  const named = typeof env.REVIEW_PROMPT_FILE === 'string' && env.REVIEW_PROMPT_FILE.trim() !== '';
  const file = named ? resolve(/** @type {string} */ (env.REVIEW_PROMPT_FILE)) : DEFAULT_PROMPT_FILE;
  let stats;
  try {
    stats = statSync(file);
  } catch {
    throw new Error(`The prompt file ${named ? 'named by prompt-file' : 'built into the action'} cannot be read`);
  }
  assert(stats.isFile(), 'The prompt file is not a regular file');
  assert(stats.size > 0 && stats.size <= MAX_PROMPT_BYTES, `The prompt file must hold between 1 and ${MAX_PROMPT_BYTES} bytes`);
  return file;
}

/**
 * Read exact git objects without materializing PR files or invoking checkout filters/hooks.
 * @param {{ repository: string, pr: number }} context
 * @param {LivePr} pr
 * @param {NodeJS.ProcessEnv} env
 * @param {{ execute?: ExecuteFn, mask?: (value: string) => unknown, now?: () => number, shouldReview?: (hash: string) => boolean }} [options]
 */
export function reviewSnapshot(context, pr, env, { execute = execFileSync, mask = value => process.stdout.write(value), now = Date.now,
  shouldReview = () => true } = {}) {
  // A prompt that cannot be used is a misconfiguration: say so before the clone and any model call.
  const prompt = promptFile(env);
  const scratch = mkdtempSync(join(tmpdir(), 'pr-review-snapshot-'));
  const checkout = join(scratch, 'code');
  const output = join(scratch, 'result');
  mkdirSync(output);
  const header = Buffer.from(`x-access-token:${env.GH_TOKEN}`).toString('base64');
  // Mask the derivative before any child can emit it. The secret is only in the environment.
  mask(`::add-mask::${header}\n::add-mask::AUTHORIZATION: basic ${header}\n`);
  // No child is handed the raw GitHub token. git authenticates with the header below, scoped to
  // github.com, which is all a partial clone's later fetches need; the model call needs none.
  const withoutToken = { ...env };
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN']) delete withoutToken[name];
  // Literal pathspecs: a changed file named like a glob or pathspec magic selects only itself.
  // git and the blob scan are not handed the provider key: only the provider call below is.
  const withoutProviderKey = { ...withoutToken };
  delete withoutProviderKey.OPENROUTER_API_KEY;
  // The engine is the pr-review.sh beside this file and nothing else: a REVIEW_ENGINE or REVIEW_BASH
  // left in a caller's environment selects nothing here, and is not passed on.
  const providerEnv = { ...withoutToken };
  for (const name of ['REVIEW_ENGINE', 'REVIEW_BASH']) delete providerEnv[name];
  const gitEnv = { ...withoutProviderKey, GIT_LFS_SKIP_SMUDGE: '1', GIT_LITERAL_PATHSPECS: '1', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${header}` };
  const git = (...args) => execute('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    { env: gitEnv, encoding: 'utf8', maxBuffer: GIT_BUFFER_BYTES, timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git('clone', '--no-checkout', '--filter=blob:none', `https://github.com/${context.repository}.git`, checkout);
    git('-C', checkout, 'fetch', 'origin', `+refs/pull/${context.pr}/head:refs/remotes/origin/review-head`);
    assert(git('-C', checkout, 'rev-parse', 'origin/review-head').trim() === pr.head.sha, 'PR moved during snapshot acquisition');
    git('-C', checkout, 'fetch', 'origin', pr.base.sha);
    // The reviewed diff runs from this commit to the head. It is recorded and re-proved by consumers.
    const mergeBase = git('-C', checkout, 'merge-base', pr.base.sha, pr.head.sha).trim();
    assert(SHA.test(mergeBase), 'PR head and base share no merge base');
    // The reviewed-hunk hash, before any model call: a head whose hunks were already reviewed is skipped here.
    // One line per changed path with its old and new blob ids: a few KB however large the diff. The
    // full -U0 diff text of a very large PR overflows execFileSync's maxBuffer, which kills the
    // child with a signal. Blob ids are
    // conservative: a rebase that changed the base side of a file re-reviews it, never the reverse.
    const hash = hunkHash(git('-C', checkout, 'diff-tree', '-r', '--no-renames', '--no-commit-id', mergeBase, pr.head.sha));
    if (!shouldReview(hash)) return { skipped: true, hunkHash: hash, mergeBaseSha: mergeBase };
    // Everything from here can refuse the PR (too large, an untracked binary). The refusal carries the
    // hash, so the review that records it is marked with the SAME hash a later run computes and that
    // run skips instead of posting the refusal again.
    try {
      return reviewParts();
    } catch (failure) {
      if (failure && typeof failure === 'object' && !('hunkHash' in failure)) /** @type {{ hunkHash?: string }} */ (failure).hunkHash = hash;
      throw failure;
    }
    function reviewParts() {
    const scan = blobScanner(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', checkout], { execute, env: gitEnv });
    const inRepo = (...args) => git('-C', checkout, ...args);
    // Both lists are trusted: the asset types from the BASE commit's git object, the generated
    // paths from the caller's workflow. Neither is read from a file of the pull request's head.
    const { parts, files, reviewedFiles } = buildReviewInput(inRepo,
      { context, pr, mergeBase, scan, assets: baseAssetExtensions(inRepo, pr.base.sha), generated: generatedRules(env.REVIEW_GENERATED_PATHS) });
    const bashPath = path => path.replaceAll('\\', '/');
    // One provider call a part, one after another, inside the ONE budget a review has always had.
    const deadline = now() + REVIEW_BUDGET_MS;
    // One provider call: `home` holds its input, `result` its answer and `work` is the engine's WORK_DIR.
    const ask = (input, { home, result, work }) => {
      writeFileSync(join(home, 'input.json'), input);
      const remaining = deadline - now();
      if (remaining <= 0) throw Object.assign(new Error('Reviewer exceeded its time budget.'), { code: 'ETIMEDOUT', providerOutcome: 'timeout' });
      // Every failure from here to the parsed answer is the PROVIDER's, and says which
      // class it is (review-outcome.mjs), so a review that is not required can end
      // with a warning instead of a red job. A git or GitHub failure elsewhere carries no class.
      try {
        execute('bash', [bashPath(join(scriptDir, 'review-provider.sh'))], {
          cwd: scriptDir, env: { ...providerEnv, PR_NUMBER: String(context.pr), PR_HEAD_REF: pr.head.ref,
            PR_BASE_REF: pr.base.ref, PR_AUTHOR: pr.user.login, REPO: context.repository, WORK_DIR: bashPath(work),
            REVIEW_PROMPT: bashPath(prompt),
            REVIEW_INPUT: bashPath(join(home, 'input.json')), REVIEW_OUTPUT: bashPath(result) },
          timeout: remaining, maxBuffer: 2_000_000, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (failure) {
        if (failure && typeof failure === 'object') /** @type {{ providerOutcome?: string | null }} */ (failure).providerOutcome = classifyProviderProcess(failure);
        throw failure;
      }
      // A missing or unreadable output file, and a model.json the wrapper's own jq
      // wrote that does not parse, are the WRAPPER's or the filesystem's failure: they throw
      // unclassed (red). Only a response.json that was read and does not parse can be `malformed`,
      // and only when its text could not hold a finding.
      const responseText = readFileSync(join(result, 'response.json'), 'utf8');
      const answerModel = JSON.parse(readFileSync(join(result, 'model.json'), 'utf8'));
      let parsed;
      try {
        parsed = JSON.parse(responseText);
      } catch (failure) {
        const outcome = !paidTier(answerModel) ? classifyUnadmittedTier(answerModel) : textMayHoldFindings(responseText) ? null : 'malformed';
        throw Object.assign(new Error(`Provider did not return a review: ${boundedReason(String(/** @type {Error} */ (failure)?.message))}`), { providerOutcome: outcome });
      }
      const answer = { response: parsed, model: answerModel };
      const response = answer.response;
      if (!(response && typeof response === 'object' && typeof response.summary === 'string' && Array.isArray(response.fixes))) {
        // The engine accepts any object with a `fixes` key and a
        // non-empty summary of any type, so a paid answer with a located BLOCKING finding can arrive
        // beside an object summary, or with `fixes` grouped by severity. Only an answer that carries
        // nothing that could be a finding is `malformed`; anything else stays unclassed (red).
        const outcome = !paidTier(answer.model) ? classifyUnadmittedTier(answer.model) : mayHoldFindings(response) ? null : 'malformed';
        throw Object.assign(new Error('Provider did not return a review'), { providerOutcome: outcome });
      }
      // A well-shaped answer may still be the engine's last-resort extraction of text
      // that was not a complete review. A paid answer stands only when the model's own text is one
      // complete JSON review; otherwise it is refused, red when that text could name a finding. An
      // unpaid answer is refused later for its tier anyway. A missing raw answer is the wrapper's
      // failure: unclassed (red), like a missing response.json.
      if (paidTier(answer.model)) {
        const text = rawAnswerText(readFileSync(join(result, 'raw-response.json'), 'utf8'));
        if (text === null || !completeAnswer(response, text)) {
          throw Object.assign(new Error('The paid tier did not answer with one complete JSON review (it was cut off, or is not JSON), ' +
            'so the engine read its text as a clean review; this driver does not post that.'),
          { providerOutcome: text !== null && !answerTextMayHoldFindings(text) ? 'malformed' : null });
        }
      }
      return answer;
    };
    const directories = home => {
      const made = { home, result: join(home, 'result'), work: join(home, 'work') };
      for (const directory of [made.result, made.work]) mkdirSync(directory, { recursive: true });
      return made;
    };
    const answers = parts.map((part, index) => {
      // The first part keeps the paths a one-request review has always used. The engine deletes
      // its WORK_DIR when it exits, so every later part is handed an empty directory of its own.
      const asked = ask(part.input, index === 0 ? { home: scratch, result: output, work: checkout } :
        directories(join(scratch, `part-${index + 1}`)));
      // Once a tier that may not issue a verdict answered, nothing after it can produce a
      // verdict, so a refusal of its findings is the provider's failure too, of the paid tier's class.
      try {
        return checkPart(index, part, asked);
      } catch (failure) {
        if (!paidTier(asked.model) && failure && typeof failure === 'object' && !('providerOutcome' in failure)) {
          /** @type {{ providerOutcome?: string | null }} */ (failure).providerOutcome = classifyUnadmittedTier(asked.model);
        }
        throw failure;
      }
    });
    const merged = mergePartAnswers(answers);
    return { ...merged, mergeBaseSha: mergeBase, reviewedFiles, hunkHash: hash };
    /**
     * One part's answer, its findings located; one correction turn for the refused ones.
     * @param {number} index @param {{ input: string, paths: string[] }} part @param {{ response: any, model: any }} answer
     */
    function checkPart(index, part, answer) {
      // A part may cite only what IT was sent: a finding about a file another part holds is about
      // text this request never saw, and is refused like any other unlocatable anchor.
      const sent = Object.create(null);
      for (const path of part.paths) sent[path] = files[path];
      // An answer from a tier that may not issue a verdict is handed back as it is: none of its
      // findings is located or kept, and it is not asked for a correction. Its model makes the
      // whole review unadmitted (mergePartAnswers), so nothing of it is ever posted.
      if (!paidTier(answer.model)) return answer;
      // The shape, before a single fix is looked at. The correction request and the merge of its
      // answer both keep `summary` and `fixes` only, so a finding under another key would be gone
      // by the time the finished review is checked.
      requireReviewShape(answer.response);
      const refusals = findingRefusals(answer.response, sent);
      if (refusals.length > 0) {
        // ONE correction turn a request, never a second: the reviewer is told what was refused and
        // why, and answers again. Without it the retry of the whole review fails the same way.
        if (deadline - now() <= 0) {
          throw new Error(refusalReason(refusals, 'The time budget left no room to ask the reviewer for a correction.'));
        }
        const first = answer.response;
        answer = ask(correctionInput(part.input, first, refusals), directories(join(scratch, `part-${index + 1}-correction`)));
        // The same check for the correction: a correction another tier wrote corrects nothing, and
        // is never merged with the paid answer's findings under one model's name.
        if (!paidTier(answer.model)) return answer;
        requireReviewShape(answer.response);
        // A NON-BLOCKING finding whose anchor is STILL not in the snapshot is dropped, and the review
        // says so. A BLOCKING one is never dropped (that would downgrade REQUEST_CHANGES
        // to COMMENT) and, like a bad severity, fails the review as before.
        const dropped = dropUnlocatableFindings(answer.response, findingRefusals(answer.response, sent));
        assert(dropped.remaining.length === 0, dropped.remaining.length === 0 ? '' :
          refusalReason(dropped.remaining, 'The reviewer was told what was refused and did not correct it in its one correction turn.'));
        if (dropped.note) process.stdout.write(`::warning::${dropped.note.trim()}\n`);
        answer = { ...answer, response: dropped.response };
        // The turn corrects the refused findings only: every other finding of the first answer stands as it was.
        answer = { ...answer, response: keepUnrefused(first, answer.response, refusals) };
      }
      return answer;
    }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Publication: the native review, its marker, the skip and the reconciliation

/** The first line of every review this engine posts. Everything a later run needs is on it. */
export const REVIEW_MARKER = '<!-- seriousgeese-pr-review:v2';
const MARKER_LINE = /^<!-- seriousgeese-pr-review:v2 hunks=([a-f0-9]{64}) outcome=(clean|findings|unreviewed)(?: base=([a-f0-9]{40}))? -->$/;
/** The states a review this action posted can be in: as posted (COMMENT, REQUEST_CHANGES) or dismissed since. */
export const MARKER_REVIEW_STATES = Object.freeze(['COMMENTED', 'CHANGES_REQUESTED', 'DISMISSED']);
export const FINDINGS_SCHEMA = 'seriousgeese.pr-review-findings/v2';
/** The most UTF-8 bytes of a review body. GitHub refuses 65,536; the bound leaves room for its own notice. */
export const BODY_LIMIT = 60_000;
export const BODY_SHORTENED = '_This review was shortened to fit the size limit of a review._';
/** Who posts the reviews when the token is the workflow's own GITHUB_TOKEN. */
export const BOT_LOGINS = Object.freeze(['github-actions[bot]', 'github-actions']);

/**
 * The logins whose marker reviews count as this reviewer's: REVIEW_BOT_LOGINS (the action's
 * `reviewer-logins` input, separated by commas or line breaks) when it names any, else BOT_LOGINS.
 * A consumer that posts with an app or a machine user's token names that login here; a wrong or
 * missing one means the reviewer never finds its own earlier reviews, so a bad value throws.
 * @param {NodeJS.ProcessEnv} env
 */
export function reviewerLogins(env) {
  const named = String(env.REVIEW_BOT_LOGINS ?? '').split(/[,\r\n]+/).map(login => login.trim()).filter(Boolean);
  if (named.length === 0) return BOT_LOGINS;
  assert(named.length <= 10 && named.every(login => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/.test(login)),
    'reviewer-logins must hold at most ten GitHub logins');
  return Object.freeze(named);
}

/**
 * The marker line. `baseSha` is the base commit the review was made against; every review this
 * action posts records it. A marker without one is from before the base was recorded: it still
 * identifies the review as this reviewer's, and is never taken as covering anything.
 * @param {{ hunkHash: string, outcome: string, baseSha?: string }} facts
 */
export const reviewMarker = ({ hunkHash, outcome, baseSha }) => `${REVIEW_MARKER} hunks=${hunkHash} outcome=${outcome}${baseSha ? ` base=${baseSha}` : ''} -->`;

/**
 * The marker facts of a review body, or null when it is not one of ours. The marker counts only as
 * the body's exact FIRST line, where this action writes it. A marker anywhere else is a quotation
 * (a review that cites another, a fenced diff of this file) and identifies nothing.
 */
export function parseMarker(body) {
  const text = String(body ?? '');
  const end = text.indexOf('\n');
  const match = MARKER_LINE.exec((end === -1 ? text : text.slice(0, end)).replace(/\r$/, ''));
  return match ? { hunkHash: match[1], outcome: match[2], ...(match[3] ? { baseSha: match[3] } : {}) } : null;
}

/** The reviewed-hunk hash: the changed lines from the merge base to the head, with no context. */
export function hunkHash(diffText) {
  return createHash('sha256').update(String(diffText)).digest('hex');
}

export const reviewEvent = findings => findings.some(finding => finding.required) ? 'REQUEST_CHANGES' : 'COMMENT';

function markdown(value) {
  return String(value).replace(/[\\`*_[\]<>#~]/g, '\\$&').replace(/[\r\n]+/g, ' ')
    // GitHub links mentions, issue references and bare URLs after markdown escaping; a zero-width
    // space splits each trigger so nobody is notified or linked from quoted reviewer text.
    .replace(/@/g, '@\u200b').replace(/#(?=\d)/g, '#\u200b').replace(/\bGH-(?=\d)/gi, '$&\u200b')
    .replace(/:\/\//g, ':\u200b//').replace(/www\./gi, 'www\u200b.');
}

/**
 * markdown() for text that starts a paragraph of its own (the summary, an inline comment's
 * rationale). There the first characters could open a block instead of being read as text: a
 * fence, a heading, an HTML block and a quote are already escaped by markdown(); this also takes
 * away indentation (an indented code block), a list marker and a setext or table lead.
 */
function paragraph(value) {
  return markdown(String(value ?? '').trim()).replace(/^(\d{1,9})([.)])/, '$1\\$2').replace(/^[-+=|]/, '\\$&');
}

/** `text` cut to at most `max` characters, whole code points only, with an ellipsis when cut. */
function clip(text, max) {
  const chars = Array.from(String(text ?? ''));
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('')}…`;
}

/** The largest n in 0..max for which fits(n) holds, when fits(0) does and fits never recovers once it fails. */
function largestFitting(max, fits) {
  let low = 0;
  let high = max;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

const REDUCED_MODES = {
  hunks: 'Diff hunks with bounded context only; the unchanged rest of the file was not sent',
  generated: 'Generated file: diff only',
  binary: 'Binary asset: change metadata only, content not reviewed',
  lfs: 'Git LFS pointer: pointer change only, asset not reviewed',
  deleted: 'Deleted binary file, submodule pointer or generated file: the removal only, former content not sent',
};
/** The most paths one reduced mode names in a review body; the rest are counted. */
export const MODE_PATHS_NAMED = 20;

/**
 * What a review body says about the files that were not reviewed in full: per reduced mode, how
 * many files and the first MODE_PATHS_NAMED of their paths. It is all the result document carries
 * about the reviewed files, so a pull request of thousands of files crosses in a few kilobytes.
 * @param {{ path: string, mode: string }[]} reviewedFiles
 * @returns {{ mode: string, count: number, paths: string[] }[]}
 */
export function reducedModes(reviewedFiles) {
  return Object.keys(REDUCED_MODES).flatMap(mode => {
    const paths = reviewedFiles.filter(file => file.mode === mode).map(file => file.path);
    return paths.length === 0 ? [] : [{ mode, count: paths.length, paths: paths.slice(0, MODE_PATHS_NAMED) }];
  });
}

function reviewModes(reduced) {
  const lines = reduced.map(({ mode, count, paths }) =>
    `- ${REDUCED_MODES[mode]} (${count}): ${paths.map(markdown).join(', ')}${count > paths.length ? `, and ${count - paths.length} more` : ''}`);
  return lines.length === 0 ? '' : `Not every changed file was reviewed in full:\n${lines.join('\n')}\n\n`;
}

const findingLine = finding => `- **${finding.required ? 'blocking' : 'minor'}** ${markdown(finding.path)}:${finding.line}` +
  `${finding.side === 'base' ? ' (base)' : ''} — ${markdown(finding.rationale)} Action: ${markdown(finding.action)}`;

/** One blocking finding by location and rule alone: what is kept of it when its text does not fit. */
const locationLine = finding => `- **blocking** ${markdown(finding.path)}:${finding.line}${finding.side === 'base' ? ' (base)' : ''} — ${markdown(finding.rule)}`;

/**
 * The review body. The marker line first, then the outcome, the reviewer's summary, the blocking
 * findings, the optional ones, and the optional findings again as one fenced JSON block (the
 * machine-readable copy, which the next review of this PR reads back). The run link is the LAST line.
 * `reviewedFiles` is summarised by reducedModes; a caller that already holds the summary passes
 * `reduced` instead. `baseSha` goes into the marker. `inline` says whether the review is posted
 * with its blocking findings as inline comments too (false for the body-only retry).
 *
 * A body over BODY_LIMIT is made to fit by leaving out WHOLE pieces, never by cutting text: the
 * marker, the JSON fence with both its ends and the run link are in every body, and the body says
 * how many findings it holds and how many it left out. See fitBody.
 * @typedef {{ path: string, line: number, side: string, rule: string, anchor: string, rationale: string, action: string, severity: string, required: boolean }} Finding
 * @typedef {{ hunkHash: string, headSha: string, baseSha?: string, summary?: string, findings?: Finding[], reviewedFiles?: { path: string, mode: string }[],
 *   reduced?: { mode: string, count: number, paths: string[] }[], model?: { tier?: string, model?: string }, error?: string, runUrl: string,
 *   inline?: boolean }} BodyFacts
 * @param {BodyFacts} facts
 */
export function renderReviewBody(facts) {
  const full = composeBody(facts);
  return utf8Bytes(full) <= BODY_LIMIT ? full : fitBody(facts);
}

/**
 * What a shortened body leaves out. Each field is one whole piece:
 * @typedef {{ clip?: number, summary?: number, optionalLines?: boolean, json?: number, modes?: boolean, blocking?: number, located?: number }} BodyCut
 *   clip           characters of a finding's rationale and action kept in its list line
 *   summary        characters of the summary kept
 *   optionalLines  false: the minor findings are in the JSON block only
 *   json           how many minor findings the JSON block holds (whole entries)
 *   modes          false: the list of files not reviewed in full is left out
 *   blocking       how many blocking findings are listed with their text
 *   located        how many more are listed by location and rule only
 * @param {BodyFacts} facts @param {BodyCut} [cut]
 */
function composeBody({ hunkHash: hash, headSha, baseSha, summary, findings = [], reviewedFiles = [], reduced = reducedModes(reviewedFiles),
  model, error, runUrl, inline = true }, cut) {
  const outcome = error ? 'unreviewed' : findings.some(finding => finding.required) ? 'findings' : 'clean';
  const blocking = findings.filter(finding => finding.required);
  const optional = findings.filter(finding => !finding.required);
  const line = finding => findingLine(cut?.clip === undefined ? finding :
    { ...finding, rationale: clip(finding.rationale, cut.clip), action: clip(finding.action, cut.clip) });
  const head = [reviewMarker({ hunkHash: hash, outcome, baseSha }), `## PR review: ${outcome}`, '', `Reviewed head: ${headSha}`, ''];
  // What of each kind this body holds: the counts its closing note states.
  const listed = blocking.slice(0, cut?.blocking ?? blocking.length);
  const located = blocking.slice(listed.length, listed.length + (cut?.located ?? 0));
  const unlisted = blocking.length - listed.length - located.length;
  const kept = optional.slice(0, cut?.json ?? optional.length);
  const omitted = optional.length - kept.length;
  if (error) {
    head.push(`This PR could not be machine-reviewed: ${markdown(error)}`, '',
      'A maintainer reviews it by hand and dismisses this review with a reason, or the PR is changed as the reason says.', '');
  } else {
    head.push(paragraph(cut?.summary === undefined ? summary : clip(summary, cut.summary)), '');
    if (blocking.length > 0) {
      head.push(`${blocking.length} blocking finding(s) (security, data loss or corruption, cross-tenant data exposure or a common-path crash). ` +
        'Fix them and push; this review is dismissed once a review of the new head stands. A wrong finding is dismissed by a maintainer with a reason.', '',
      ...listed.map(line), ...located.map(locationLine),
      ...(unlisted > 0 ? [`- and ${unlisted} more, not listed here.`] : []), '');
    }
    if (optional.length > 0) {
      const where = omitted > 0 ? `${kept.length} of them are in the JSON block below; the other ${omitted} are left out of this review.`
        : 'They are in the JSON block below only.';
      head.push(`${optional.length} minor finding(s), which do not block the merge. Nothing files them as follow-up work, so fix them in this change:`, '',
        ...(cut?.optionalLines === false ? [where] : optional.map(line)), '', '```json',
        JSON.stringify({ schema: FINDINGS_SCHEMA, headSha, findings: kept.map(({ path, line: at, side, rule, anchor, rationale, action, severity }) =>
          ({ path, line: at, side, rule, anchor, rationale, action, severity })) }, null, 2), '```', '');
    }
    if (blocking.length === 0 && optional.length === 0) head.push('No defect found.', '');
    if (cut?.modes !== false) head.push(reviewModes(reduced));
    if (model?.model) head.push(`Model: ${markdown(model.model)}`, '');
  }
  if (cut) {
    // The account of what is here and what is not. It promises a copy only where there is one: the
    // inline comments of a review posted with them. The run keeps no fuller text than this body.
    head.push(BODY_SHORTENED, '');
    if (optional.length > 0) {
      head.push(`- Minor findings: ${kept.length} of ${optional.length} are in the JSON block${omitted > 0 ? `; ${omitted} are left out` : ''}.`);
    }
    if (blocking.length > 0) {
      head.push(`- Blocking findings: ${listed.length} of ${blocking.length} are listed with their text` +
        `${located.length > 0 ? `, ${located.length} more by location only` : ''}${unlisted > 0 ? `; ${unlisted} are not listed` : ''}. ` +
        (inline ? `Each of the ${blocking.length} is also an inline comment on the changed lines, with its full text.`
          : 'This review has no inline comments, so what is not listed here is not in this review.'));
    }
    head.push(`- Text that is in neither this body nor ${inline ? 'an inline comment' : 'an inline comment (this review has none)'} is kept nowhere else, ` +
      'unless the workflow itself stores the result of the review job.', '');
  }
  head.push(`[Review run](${runUrl})`);
  return head.join('\n');
}

/**
 * A body over BODY_LIMIT, made to fit. Pieces go in this order until it does, each one whole:
 * finding lines are clipped and the summary shortened; the minor findings' list lines go (the JSON
 * block repeats them); then minor findings leave the JSON block from its end, whole entries, so
 * what remains still parses; then the summary is cut short and the list of reduced-mode files
 * goes; then blocking findings keep only their location and rule, from the end; last, those lines
 * leave too. The fence is rendered after its content is chosen, so it always has its closing line,
 * the closing note counts what was kept, and the run link is always the last line.
 * @param {BodyFacts} facts
 */
function fitBody(facts) {
  const findings = facts.findings ?? [];
  const optional = findings.filter(finding => !finding.required).length;
  const blocking = findings.length - optional;
  const fits = cut => utf8Bytes(composeBody(facts, cut)) <= BODY_LIMIT;
  /** @type {BodyCut} */
  let cut = { clip: 300, summary: 2000 };
  const steps = [
    () => ({ ...cut, optionalLines: false }),
    () => ({ ...cut, json: largestFitting(optional, count => fits({ ...cut, json: count })) }),
    () => ({ ...cut, summary: 200, modes: false }),
    // Every blocking finding stays on the page, the last ones by location only.
    () => { const withText = largestFitting(blocking, count => fits({ ...cut, blocking: count, located: blocking - count })); return { ...cut, blocking: withText, located: blocking - withText }; },
    () => ({ ...cut, blocking: 0, located: largestFitting(blocking, count => fits({ ...cut, blocking: 0, located: count })) }),
  ];
  for (const step of steps) {
    if (fits(cut)) break;
    cut = step();
  }
  // Nothing bounded is left to drop; boundBody is the last resort and keeps the marker and the link.
  return boundBody(composeBody(facts, cut));
}

const utf8Bytes = text => Buffer.byteLength(text, 'utf8');
const utf8Prefix = (text, bytes) => text.slice(0, new TextEncoder().encodeInto(text, new Uint8Array(bytes)).read);
/** Bound any text WITHOUT losing its first line (the marker) or its last (the run link). It cuts text; renderReviewBody does not rely on it. */
export function boundBody(body, limit = BODY_LIMIT) {
  if (utf8Bytes(body) <= limit) return body;
  const whole = body.trimEnd();
  const tail = `\n\n${BODY_SHORTENED}\n\n${whole.slice(whole.lastIndexOf('\n') + 1)}\n`;
  if (utf8Bytes(tail) >= limit) return utf8Prefix(body, limit);
  let head = utf8Prefix(body, limit - utf8Bytes(tail));
  const lineBreak = head.lastIndexOf('\n');
  if (lineBreak > 0) head = head.slice(0, lineBreak);
  return `${head.trimEnd()}${tail}`;
}

/** The inline comments of the blocking findings, in the review-comments API's shape. */
export const inlineComments = findings => findings.filter(finding => finding.required).map(finding => ({
  path: finding.path, line: finding.line, side: finding.side === 'base' ? 'LEFT' : 'RIGHT',
  body: `**Blocking: ${markdown(finding.rule)}**\n\n${paragraph(finding.rationale)}\n\nAction: ${markdown(finding.action)}`,
}));

/**
 * This reviewer's marker reviews on a PR, newest last, each { id, state, commitId, hunkHash,
 * outcome, baseSha, body }; `baseSha` is null for a marker that records none. A review is this reviewer's when one of its logins wrote it, its first line is
 * the marker, and its state is one this action leaves a review in (never an approval or a draft).
 */
export function markerReviews(reviews, logins = BOT_LOGINS) {
  return reviews.filter(review => logins.includes(review.user?.login) && MARKER_REVIEW_STATES.includes(review.state) && parseMarker(review.body))
    .map(review => ({ id: review.id, state: review.state, commitId: typeof review.commit_id === 'string' ? review.commit_id : null,
      body: review.body, baseSha: null, ...parseMarker(review.body) }))
    .sort((a, b) => a.id - b.id);
}

/**
 * Whether one marker review covers a snapshot: it stands (not dismissed), GitHub records it against
 * this head, its marker names this base, and it read these hunks. All three facts, because a review
 * is made under the policy of its base (which asset types the base tracks): the same hunks against
 * another base, or on another head, were not reviewed by it. A marker that records no base covers
 * nothing.
 * @param {{ state: string, commitId: string | null, baseSha: string | null, hunkHash: string } | undefined} review
 * @param {{ hunkHash: string, headSha: string, baseSha: string }} snapshot
 */
export function coversSnapshot(review, { hunkHash, headSha, baseSha }) {
  return Boolean(review && review.state !== 'DISMISSED' && SHA.test(String(headSha)) && review.commitId === headSha &&
    SHA.test(String(baseSha)) && review.baseSha === baseSha && review.hunkHash === hunkHash);
}

/**
 * Should this snapshot be reviewed again? Not when the newest marker review covers it
 * (coversSnapshot). A dismissed review does not count: a maintainer dismissed it to re-open the
 * question, or the engine dismissed its own stale block, and either way the head owes a result.
 * @param {Parameters<typeof coversSnapshot>[0][]} priorMarkerReviews @param {Parameters<typeof coversSnapshot>[1]} snapshot
 */
export function shouldSkip(priorMarkerReviews, snapshot) {
  return coversSnapshot(priorMarkerReviews.at(-1), snapshot);
}

/**
 * The earlier marker reviews that still block and must be dismissed once `postedId` stands: only
 * those GitHub records against a full commit id that is NOT `headSha`, the head `postedId` is for.
 * A block recorded against that head is never superseded by a run for the same head or an older
 * one; it goes when a later head is reviewed, or when a maintainer dismisses it. A block whose
 * commit GitHub does not give, or gives malformed, cannot be shown to be superseded: it stays
 * (unplacedRequests), for a maintainer.
 */
export const staleRequests = (priorMarkerReviews, postedId, headSha) =>
  priorMarkerReviews.filter(review => review.state === 'CHANGES_REQUESTED' && review.id !== postedId &&
    typeof review.commitId === 'string' && SHA.test(review.commitId) && review.commitId !== headSha);

/** The earlier marker reviews that still block and are left standing because no valid commit id places them. */
export const unplacedRequests = (priorMarkerReviews, postedId) =>
  priorMarkerReviews.filter(review => review.state === 'CHANGES_REQUESTED' && review.id !== postedId &&
    !(typeof review.commitId === 'string' && SHA.test(review.commitId)));

/** The optional findings of the newest marker review, for `untrusted.previousFindings`. */
export function previousFindings(priorMarkerReviews) {
  const latest = priorMarkerReviews.at(-1);
  const block = /```json\n([\s\S]*?)\n```/.exec(latest?.body ?? '');
  if (!block) return [];
  try {
    const parsed = JSON.parse(block[1]);
    if (parsed?.schema !== FINDINGS_SCHEMA || !Array.isArray(parsed.findings)) return [];
    return parsed.findings.slice(0, 100).filter(finding => safeRecordPath(finding?.path) && typeof finding.rule === 'string')
      .map((finding, index) => ({ id: `P-${index + 1}`, path: finding.path, rule: finding.rule, anchor: finding.anchor,
        rationale: finding.rationale, action: finding.action }));
  } catch {
    return [];
  }
}

/**
 * The head the newest COMPLETED marker review read, from its `Reviewed head:` line: a string, null
 * when that review does not say, or undefined when no review of this PR was completed (a first
 * review). A refusal (`unreviewed`) read no code, so it is passed over. The line is written before
 * the reviewer's summary, which is flattened to one line, so the first match is the producer's own.
 */
export function previousReviewedHead(priorMarkerReviews) {
  const latest = priorMarkerReviews.filter(review => review.outcome !== 'unreviewed').at(-1);
  if (!latest) return undefined;
  return /^Reviewed head: ([a-f0-9]{40})$/m.exec(latest.body ?? '')?.[1] ?? null;
}

/** @typedef {{ number: number, state: string, draft?: boolean, title?: string, body?: string | null, user: { login: string }, head: { sha: string, ref: string }, base: { sha: string, ref: string, repo?: { full_name?: string } } }} LivePr */
/** @typedef {Error & { code?: string, status?: number, signal?: string, path?: string, spawnargs?: string[], stderr?: unknown, hunkHash?: string }} ReviewFailure */

/** The facts of this run from the environment. Nothing here grants anything; it names the PR and the run. */
export function reviewContext(env) {
  const repository = env.GITHUB_REPOSITORY;
  assert(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository), 'Invalid repository');
  const pr = canonicalPositive(String(env.REVIEW_PR_NUMBER ?? env.PR_NUMBER ?? ''), 'PR number');
  const runId = env.GITHUB_RUN_ID ? canonicalPositive(env.GITHUB_RUN_ID, 'Run ID') : 0;
  const attempt = env.GITHUB_RUN_ATTEMPT ? canonicalPositive(env.GITHUB_RUN_ATTEMPT, 'Run attempt') : 1;
  return { repository, pr, runUrl: `https://github.com/${repository}/actions/runs/${runId}/attempts/${attempt}` };
}

async function listAll(api, endpoint) {
  const items = [];
  for (let page = 1; ; page++) {
    const batch = await api(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    assert(Array.isArray(batch), `GitHub did not list ${endpoint}`);
    items.push(...batch);
    if (batch.length < 100) break;
    assert(page < 20, `Too many pages of ${endpoint} to read safely`);
  }
  return items;
}

// ---------------------------------------------------------------------------------------------
// The result document: the one thing that crosses from the review half to the post half

export const RESULT_SCHEMA = 'seriousgeese.pr-review-result/v1';
/** The largest document the post half reads at all. */
export const MAX_RESULT_BYTES = 4_000_000;
/**
 * The largest document written to the `result` output. A job output travels to the next job as an
 * environment variable there, and one variable of more than about 128 KB cannot be handed to a
 * process on Linux. A larger document is still written to the result file.
 */
export const MAX_RESULT_OUTPUT_BYTES = 100_000;
/** The most characters of a NO_RETRY refusal a document carries. */
export const MAX_RESULT_ERROR = 1500;
/** The outcomes of a document with nothing to post: a skip, or the class of a provider outage. */
export const NOTHING_TO_POST = Object.freeze(['skipped', ...PROVIDER_FAILURES]);
/**
 * WHY a document has nothing to post. These are all the reasons the review half has, and the post
 * half accepts no other:
 *
 *   not-open              the pull request is closed or merged
 *   draft                 the pull request is a draft
 *   already-reviewed      the newest review of this reviewer already read these hunks and stands
 *   provider-unavailable  the provider could not answer a review that is not required
 *
 * Only `already-reviewed` lets the post half write anything (the dismissals an interrupted run
 * left), and only after it matched the document's head and base against the live pull request.
 */
export const NO_POST_REASONS = Object.freeze(['not-open', 'draft', 'already-reviewed', 'provider-unavailable']);
const NO_POST_TEXT = Object.freeze({
  'not-open': 'the pull request was not open',
  draft: 'the pull request was a draft',
  'already-reviewed': 'the newest review already read these hunks',
});

const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Exactly these keys: all of `required`, and nothing outside `required` and `optional`. */
function exactKeys(value, what, required, optional = []) {
  requireValue(plainObject(value), `${what} is not an object`);
  const keys = Object.keys(value);
  requireValue(required.every(key => Object.hasOwn(value, key)) && keys.every(key => required.includes(key) || optional.includes(key)),
    `${what} does not have exactly the expected fields`);
}
const boundedText = (value, what, max) => {
  requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= max, `${what} is not text of 1 to ${max} characters`);
  return value;
};

/**
 * The document of a review with nothing to post. It always says WHY (`reason`, one of
 * NO_POST_REASONS) and which head and base of the pull request that was decided for. Its outcome is
 * `skipped`, or for `provider-unavailable` the class of the outage (`outcome`). A skip for hunks
 * already read also carries their hash, so the post half can finish the dismissals an earlier,
 * interrupted run of it left undone. No such document can ever post.
 * @param {{ repository: string, pr: number }} context @param {string} reason
 * @param {{ headSha: string, baseSha: string, hunkHash?: string, outcome?: string }} facts
 */
export function nothingToPost({ repository, pr }, reason, { headSha, baseSha, hunkHash, outcome = 'skipped' }) {
  return { schema: RESULT_SCHEMA, repository, pr, action: 'none', outcome, reason, headSha, baseSha,
    ...(reason === 'already-reviewed' ? { hunkHash } : {}) };
}

/**
 * THE POST HALF'S GATE: a result document, from its text, or a throw. Nothing in the text is
 * trusted for its shape. Every field is checked against the same bounds the review half applies,
 * unknown fields are refused, and what can be derived is derived here and never read:
 *
 *   - `required` comes from the severity, so no document can make a minor finding block or a
 *     blocking one optional;
 *   - the review event comes from the findings (COMMENT or REQUEST_CHANGES; nothing can approve);
 *   - a posted result must name an admitted paid tier, or be a NO_RETRY refusal of the PR itself;
 *   - `outcome` must be the one the findings imply.
 *
 * The caller still has to match `repository`, `pr`, `headSha` and `baseSha` against GitHub (publishReview).
 * @param {unknown} text
 */
export function parseResult(text) {
  requireValue(typeof text === 'string' && text.trim().length > 0, 'No review result was given');
  requireValue(Buffer.byteLength(text) <= MAX_RESULT_BYTES, `The review result is over ${MAX_RESULT_BYTES} bytes`);
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error('The review result is not JSON');
  }
  requireValue(plainObject(doc) && doc.schema === RESULT_SCHEMA, `The review result is not a ${RESULT_SCHEMA} document`);
  requireValue(typeof doc.repository === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(doc.repository), 'The review result names no repository');
  requireValue(Number.isSafeInteger(doc.pr) && doc.pr > 0, 'The review result names no pull request');
  const identity = { schema: RESULT_SCHEMA, repository: doc.repository, pr: doc.pr };
  const commits = () => {
    requireValue(typeof doc.headSha === 'string' && SHA.test(doc.headSha), 'The review result names no head commit');
    requireValue(typeof doc.baseSha === 'string' && SHA.test(doc.baseSha), 'The review result names no base commit');
    return { headSha: doc.headSha, baseSha: doc.baseSha };
  };
  const snapshot = () => {
    const named = commits();
    requireValue(typeof doc.hunkHash === 'string' && /^[a-f0-9]{64}$/.test(doc.hunkHash), 'The review result carries no reviewed-hunk hash');
    return { ...named, hunkHash: doc.hunkHash };
  };
  if (doc.action === 'none') {
    // "Nothing to post" is a claim like any other: it must say why, from the reasons the review
    // half has, and for which head and base. A bare skip is refused.
    requireValue(typeof doc.reason === 'string' && NO_POST_REASONS.includes(doc.reason), 'The review result does not say why there is nothing to post');
    const covered = doc.reason === 'already-reviewed';
    const named = covered ? snapshot() : commits();
    exactKeys(doc, 'The review result', ['schema', 'repository', 'pr', 'action', 'outcome', 'reason', 'headSha', 'baseSha', ...(covered ? ['hunkHash'] : [])]);
    requireValue(NOTHING_TO_POST.includes(doc.outcome), 'The review result has an unknown outcome');
    // An outage is the one reason with a class for an outcome; every other reason is a skip.
    requireValue((doc.reason === 'provider-unavailable') === (doc.outcome !== 'skipped'), 'The review result has an outcome its reason does not imply');
    return { ...identity, action: 'none', outcome: doc.outcome, reason: doc.reason, ...named };
  }
  requireValue(doc.action === 'post', 'The review result has an unknown action');
  const posted = { ...identity, action: 'post', ...snapshot() };
  const common = ['schema', 'repository', 'pr', 'action', 'outcome', 'headSha', 'baseSha', 'hunkHash'];
  if (Object.hasOwn(doc, 'error')) {
    exactKeys(doc, 'The review result', [...common, 'error']);
    boundedText(doc.error, 'The refusal', MAX_RESULT_ERROR);
    // Only a refusal of the PR itself is ever posted. An outage is not a statement about the PR.
    requireValue(permanentReason(doc.error), 'The review result carries a failure that is not a refusal of the pull request');
    requireValue(doc.outcome === 'unreviewed', 'The review result has an outcome its content does not imply');
    return { ...posted, outcome: 'unreviewed', error: doc.error };
  }
  exactKeys(doc, 'The review result', [...common, 'summary', 'findings', 'reducedModes', 'model']);
  requireValue(typeof doc.summary === 'string' && doc.summary.length <= 8000, 'The review summary is not text of at most 8000 characters');
  requireValue(Array.isArray(doc.findings) && doc.findings.length <= 100, 'The review result does not hold a list of at most 100 findings');
  const findings = doc.findings.map((finding, index) => {
    const what = `Finding ${index + 1}`;
    exactKeys(finding, what, ['path', 'line', 'side', 'rule', 'anchor', 'rationale', 'action', 'severity']);
    requireValue(SEVERITIES.includes(finding.severity), `${what} has an unknown severity`);
    requireValue(safeRecordPath(finding.path), `${what} has an unsafe path`);
    requireValue(Number.isSafeInteger(finding.line) && finding.line > 0, `${what} has an invalid line`);
    requireValue(finding.side === 'head' || finding.side === 'base', `${what} has an invalid side`);
    return { path: finding.path, line: finding.line, side: finding.side, rule: boundedText(finding.rule, `${what}'s rule`, 200),
      anchor: boundedText(finding.anchor, `${what}'s anchor`, 4000), rationale: boundedText(finding.rationale, `${what}'s rationale`, 8000),
      action: boundedText(finding.action, `${what}'s action`, 8000), severity: finding.severity, required: finding.severity === BLOCKING };
  });
  requireValue(Array.isArray(doc.reducedModes) && doc.reducedModes.length <= Object.keys(REDUCED_MODES).length, 'The review result does not list its reduced review modes');
  const reduced = doc.reducedModes.map(entry => {
    exactKeys(entry, 'A reduced review mode', ['mode', 'count', 'paths']);
    requireValue(typeof entry.mode === 'string' && Object.hasOwn(REDUCED_MODES, entry.mode), 'A reduced review mode is unknown');
    requireValue(Array.isArray(entry.paths) && entry.paths.length >= 1 && entry.paths.length <= MODE_PATHS_NAMED && entry.paths.every(safeRecordPath),
      'A reduced review mode does not name its files safely');
    requireValue(Number.isSafeInteger(entry.count) && entry.count >= entry.paths.length && entry.count <= 1_000_000, 'A reduced review mode has an invalid count');
    return { mode: entry.mode, count: entry.count, paths: [...entry.paths] };
  });
  requireValue(new Set(reduced.map(entry => entry.mode)).size === reduced.length, 'A reduced review mode is listed twice');
  exactKeys(doc.model, 'The model of the review result', ['tier', 'model']);
  requireValue(paidTier(doc.model), 'The review result was not answered by a tier that may issue a verdict');
  const outcome = findings.some(finding => finding.required) ? 'findings' : 'clean';
  requireValue(doc.outcome === outcome, 'The review result has an outcome its content does not imply');
  return { ...posted, outcome, summary: doc.summary, findings, reducedModes: reduced, model: { tier: doc.model.tier, model: doc.model.model } };
}

/** A view of a GitHub client that can only read: the review half is handed nothing else. */
const readOnlyView = api => /** @type {GithubApi} */ ((endpoint, method = 'GET', body) => {
  assert(method === 'GET', `The review half only reads GitHub: ${String(method).slice(0, 10)} refused`);
  return api(endpoint, method, body);
});

/**
 * THE REVIEW HALF: one review of one PR head, as a result document. It reads GitHub (the pull
 * request, its reviews, its git objects) and asks the model; it posts nothing and dismisses
 * nothing. `api`, `review` (reviewSnapshot) and `log` are injectable for the tests.
 *
 * Returns a document with `action: 'none'` (a closed PR, a draft, or hunks the newest review
 * already read) or `action: 'post'` (clean, findings, or a NO_RETRY refusal of the PR). Throws when
 * the reviewer itself failed: that is not a statement about the PR, so there is nothing to post.
 * The entry point decides the exit from the provider class (review-outcome.mjs).
 * @typedef {{ skipped?: boolean, hunkHash?: string, mergeBaseSha?: string, response?: { summary: string, fixes: object[] },
 *   model?: { tier?: string, model?: string, paidFailure?: string }, reviewedFiles?: { path: string, mode: string }[] }} ReviewResult
 * @typedef {(context: { repository: string, pr: number }, pr: LivePr, env: NodeJS.ProcessEnv,
 *   options: { shouldReview: (hash: string) => boolean }) => ReviewResult | Promise<ReviewResult>} ReviewFn
 * @param {{ env?: NodeJS.ProcessEnv, api?: GithubApi, review?: ReviewFn, log?: (message: string) => void }} [options]
 */
export async function produceReview({ env = process.env, api = githubApi(env.GH_TOKEN, { readOnly: true }), review = reviewSnapshot,
  log = message => console.log(message) } = {}) {
  const context = reviewContext(env);
  const logins = reviewerLogins(env);
  const read = readOnlyView(api);
  const prefix = `repos/${context.repository}`;
  const pr = /** @type {LivePr} */ (await read(`${prefix}/pulls/${context.pr}`));
  assert(pr.number === context.pr && pr.base?.repo?.full_name === context.repository, 'Live PR identity mismatch');
  assert(SHA.test(pr.head.sha) && SHA.test(pr.base.sha), 'Invalid snapshot SHA');
  const commits = { headSha: pr.head.sha, baseSha: pr.base.sha };
  if (pr.state !== 'open' || pr.draft) {
    log(`PR #${context.pr} is ${pr.state}${pr.draft ? ' (draft)' : ''}: nothing to review.`);
    return nothingToPost(context, pr.state !== 'open' ? 'not-open' : 'draft', commits);
  }
  const prior = markerReviews(await listAll(read, `${prefix}/pulls/${context.pr}/reviews`), logins);
  const reviewedHead = previousReviewedHead(prior);
  context.previous = { findings: previousFindings(prior), ...(reviewedHead === undefined ? {} : { reviewedHead }) };
  // The snapshot computes the hunk hash first and asks before it spends a model call.
  let result;
  let error;
  let refusalHash;
  // The provider failure class, when the failure was the provider's; undefined otherwise.
  let providerOutcome;
  try {
    result = await review(context, pr, env, { shouldReview: hash => {
      if (!shouldSkip(prior, { hunkHash: hash, ...commits })) return true;
      log(`Skipped: the newest review on PR #${context.pr} (review ${prior.at(-1).id}) already read hunks ${hash} of this head, against this base.`);
      return false;
    } });
  } catch (caught) {
    const failure = /** @type {ReviewFailure} */ (caught);
    refusalHash = failure?.hunkHash;
    providerOutcome = /** @type {{ providerOutcome?: string }} */ (failure ?? {}).providerOutcome;
    error = failure.code === 'ETIMEDOUT' ? 'Reviewer exceeded its time budget.' :
      // A child that died: say which, how, and the tail of what it said. The clone's auth header is
      // registered with ::add-mask before any child runs, so a stderr line cannot leak it.
      failure.status !== undefined ? `Review provider/snapshot failed: ${[failure.path, ...(failure.spawnargs ?? [])].filter(Boolean).slice(0, 4).join(' ')} ` +
        `(${failure.signal ? `killed by ${failure.signal}${failure.code === 'ENOBUFS' ? ', output over maxBuffer' : ''}` : `exit ${failure.status}`})` +
        `${failure.stderr ? `: ${String(failure.stderr).trim().slice(-400)}` : ''}` :
        `Review did not complete: ${boundedReason(String(failure.message))}`;
  }
  // The snapshot skips for one reason only: shouldReview said the newest review read these hunks.
  if (result?.skipped) return nothingToPost(context, 'already-reviewed', { ...commits, hunkHash: result.hunkHash });
  if (!error && !paidTier(/** @type {ReviewResult} */ (result).model)) {
    error = unadmittedTierReason(/** @type {ReviewResult} */ (result).model);
    providerOutcome = classifyUnadmittedTier(/** @type {ReviewResult} */ (result).model);
  }
  // A failure of the REVIEWER is not a statement about the PR: nothing is posted. The entry point
  // decides the exit from the provider class (review-outcome.mjs).
  // The failure names the head and base it was for, so a no-post document made from it can too.
  if (error && !permanentReason(error)) throw Object.assign(new Error(error), { code: 'REVIEW_FAILED', providerOutcome, commits });
  // A refusal before the snapshot computed a hash (a path that cannot be named, a submodule) still
  // gets a marker: one derived from the head, so the same head is not refused again on a re-run.
  const hash = result?.hunkHash ?? refusalHash ?? hunkHash(`unreviewed:${pr.head.sha}`);
  const posted = { schema: RESULT_SCHEMA, repository: context.repository, pr: context.pr, action: 'post' };
  // The base as well as the head: the same head against another base is another diff.
  const snapshot = { headSha: pr.head.sha, baseSha: pr.base.sha, hunkHash: hash };
  if (error) return { ...posted, outcome: 'unreviewed', ...snapshot, error: boundedReason(error, MAX_RESULT_ERROR) };
  const answered = /** @type {{ response: { summary: string, fixes: object[] }, model: { tier: string, model: string } }} */ (result);
  // A paid answer normalizeFindings refuses (a long rule, an extra id or status, an empty action,
  // over 100 findings) may hold a located BLOCKING finding, so it is NOT classed as a provider
  // failure: it throws unclassed, and stays red whether or not the review is required.
  const findings = normalizeFindings(answered.response);
  return { ...posted, outcome: findings.some(finding => finding.required) ? 'findings' : 'clean', ...snapshot,
    summary: answered.response.summary,
    findings: findings.map(({ path, line, side, rule, anchor, rationale, action, severity }) => ({ path, line, side, rule, anchor, rationale, action, severity })),
    reducedModes: reducedModes(result?.reviewedFiles ?? []), model: { tier: answered.model.tier, model: answered.model.model } };
}

/**
 * THE POST HALF: publish one result document as a native review. It needs a token that may write
 * pull requests and nothing else: no provider key, no git, no child process.
 *
 * Nothing is posted when the document has nothing to post, when the PR is closed or a draft, when
 * its head or its base is no longer the one that was reviewed, or when the newest review of this
 * reviewer already read the same hunks and still stands (so running this half twice posts once).
 *
 * THE PULL REQUEST IS READ AGAIN before every write: right before the review is posted, and right
 * before each dismissal. The moment its head or base differs from the document's, this run writes
 * nothing more; the run for the new snapshot owns what happens next. That narrows the window in
 * which an older run could act on a newer head to one request. It does not close it: callers must
 * also run one review at a time per pull request (a workflow `concurrency:` group).
 *
 * IT FINISHES WHAT AN EARLIER RUN LEFT. When the newest review already covers the document's hunks
 * (this run's own review, posted by an attempt that then failed on a dismissal), that review's id
 * is used and the outstanding dismissals are made before this run reports success.
 *
 * Only a REQUEST_CHANGES of this reviewer recorded against a full commit id that is not the current
 * head is ever dismissed (staleRequests), and only while the review that replaces it still stands:
 * that review is read again before each dismissal, since a maintainer can dismiss it at any moment
 * and no concurrency group serialises a person.
 * Returns { outcome, skipped, reviewId }:
 *
 *   outcome   clean | findings | unreviewed (a NO_RETRY refusal, posted as a block) | skipped
 *   reviewId  set exactly when, at the END of the run, a review of this reviewer stands for the
 *             document's head, base and hunks: the one posted, or the one already there. Null
 *             otherwise, whatever was written on the way. This is the evidence a gate asks for.
 * @param {{ env?: NodeJS.ProcessEnv, api?: GithubApi, result: unknown, log?: (message: string) => void }} options `api` defaults to a client for GH_TOKEN
 */
export async function publishReview({ env = process.env, api, result, log = message => console.log(message) }) {
  const context = reviewContext(env);
  // The document is judged before a token is even looked at: a refused one costs no request.
  const doc = parseResult(result);
  assert(doc.repository === context.repository && doc.pr === context.pr, 'The review result is for another pull request');
  const reason = failure => String(/** @type {Error} */ (failure)?.message ?? failure);
  /**
   * Write the step outputs. A failure to write them is its own kind of failure (`stage: 'output'`).
   * `before` says what was done before it; `after` is appended (another file that failed). The
   * error keeps two ids apart: `published`, the review that is on the pull request, and
   * `reviewId`, the covering review the outputs would have reported, which may be none.
   * @param {{ outcome: string, skipped: boolean, reviewId: number | null }} facts
   * @param {{ before?: string, after?: string, published?: number }} [said]
   */
  const finish = (facts, { before = '', after = '', published } = {}) => {
    if (env.GITHUB_OUTPUT) {
      try {
        writeFileSync(env.GITHUB_OUTPUT, `outcome=${facts.outcome}\nskipped=${facts.skipped ? 'true' : 'false'}\nreview_id=${facts.reviewId ?? ''}\n`, { flag: 'a' });
      } catch (failure) {
        throw Object.assign(new Error(`${before}The step outputs (outcome, skipped, review-id) could not be written to GITHUB_OUTPUT: ${reason(failure)}${after}`),
          { stage: 'output', published, reviewId: facts.reviewId, cause: failure });
      }
    }
    return facts;
  };
  const nothing = (reviewId = null) => finish({ outcome: 'skipped', skipped: true, reviewId });
  // Three of the four reasons leave nothing this half could write, whatever the pull request is
  // now: it posts nothing, dismisses nothing and asks GitHub nothing.
  if (doc.action === 'none' && doc.reason !== 'already-reviewed') {
    log(`Nothing to post for head ${doc.headSha}: ${doc.reason === 'provider-unavailable' ? describeClass(doc.outcome) : NO_POST_TEXT[doc.reason]}.`);
    return nothing();
  }
  const client = api ?? githubApi(env.GH_TOKEN);
  const prefix = `repos/${context.repository}`;
  /** Why the document's snapshot is no longer the pull request, or '' while it still is. Reads GitHub each time. */
  const moved = async () => {
    const live = /** @type {LivePr} */ (await client(`${prefix}/pulls/${context.pr}`));
    assert(live.number === context.pr && live.base?.repo?.full_name === context.repository, 'Live PR identity mismatch');
    if (live.state !== 'open' || live.draft) return `is ${String(live.state).slice(0, 20)}${live.draft ? ' (draft)' : ''}`;
    if (live.head?.sha !== doc.headSha) return `moved from head ${doc.headSha} to ${String(live.head?.sha).slice(0, 40)}`;
    if (live.base?.sha !== doc.baseSha) return `moved from base ${doc.baseSha} to ${String(live.base?.sha).slice(0, 40)}`;
    return '';
  };
  const first = await moved();
  if (first) {
    log(doc.action === 'none'
      ? `::notice title=Skip not acted on::PR #${context.pr} ${first}. The skip was decided for head ${doc.headSha} on base ${doc.baseSha}; nothing was posted and nothing dismissed.`
      : `PR #${context.pr} ${first}: nothing posted for the reviewed snapshot.`);
    return nothing();
  }
  const logins = reviewerLogins(env);
  const prior = markerReviews(await listAll(client, `${prefix}/pulls/${context.pr}/reviews`), logins);
  const standing = shouldSkip(prior, doc) ? prior.at(-1) : null;
  /** Whether review `id` stands right now as this reviewer's COMMENT or REQUEST_CHANGES for the document's head, base and hunks. Reads GitHub. */
  const covering = async id => {
    const [review] = markerReviews([await client(`${prefix}/pulls/${context.pr}/reviews/${id}`)], logins);
    return review?.id === id && coversSnapshot(review, doc);
  };
  /**
   * Dismiss the stale blocks now that review `id` stands. Before EACH dismissal the covering review
   * and the pull request are read again; once either is no longer what this run acts for, nothing
   * more is dismissed. Returns what happened, by review id: `dismissed`, `left` (superseded, and
   * still standing because it stopped) and `unplaced` (no valid commit, never dismissed).
   */
  const reconcile = async id => {
    const unplaced = unplacedRequests(prior, id);
    const stale = staleRequests(prior, id, doc.headSha);
    /** @type {number[]} */
    const dismissed = [];
    const tally = () => ({ dismissed, left: stale.map(review => review.id).filter(staleId => !dismissed.includes(staleId)), unplaced: unplaced.map(review => review.id) });
    if (unplaced.length > 0) {
      log(`::notice title=Review left standing::Review(s) ${unplaced.map(review => review.id).join(', ')} by this reviewer request changes, and GitHub gives no valid ` +
        'commit for them. They cannot be shown to be superseded, so they were not dismissed. A maintainer dismisses them.');
    }
    for (const one of stale) {
      if (!(await covering(id))) {
        log(`::notice title=Reconciliation stopped::Review ${id} no longer stands for this head, base and hunks (it was dismissed or replaced). ` +
          `Stale review ${one.id} and any after it were left standing.`);
        return tally();
      }
      const now = await moved();
      if (now) {
        log(`PR #${context.pr} ${now}: stale review ${one.id} and any after it are left for the run of the new snapshot.`);
        return tally();
      }
      await client(`${prefix}/pulls/${context.pr}/reviews/${one.id}/dismissals`, 'PUT', {
        message: `Superseded by review ${id} of head ${doc.headSha.slice(0, 12)}.`, event: 'DISMISS' });
      dismissed.push(one.id);
      log(`Dismissed stale review ${one.id}.`);
    }
    return tally();
  };
  /**
   * What reconciliation and the final check did, as sentences for a diagnostic. Only what this run
   * established: which dismissals it made and which it skipped (not what stands now, which a
   * maintainer can change at any moment), and whether the final check confirmed a covering review.
   * Why it did not is in the notice `confirmed` logs; what the outputs hold is not said here,
   * because writing them may be what failed.
   * @param {{ dismissed: number[], left: number[], unplaced: number[] }} done @param {number | null} coveringId
   */
  const account = ({ dismissed, left, unplaced }, coveringId) => {
    const ids = list => list.join(', ');
    const said = [];
    if (dismissed.length === 0 && left.length === 0) said.push('It superseded no earlier review that could be dismissed.');
    if (dismissed.length > 0) said.push(`The review(s) it supersedes that were dismissed: ${ids(dismissed)}.`);
    if (left.length > 0) said.push(`Reconciliation stopped early: this run skipped dismissal of reviews ${ids(left)}.`);
    if (unplaced.length > 0) said.push(`This run skipped dismissal of reviews ${ids(unplaced)}, which request changes with no valid commit.`);
    said.push(coveringId === null
      ? 'The final check did not confirm a covering review.'
      : `The final check confirmed review ${coveringId} as covering the pull request.`);
    return `${said.join(' ')} `;
  };
  /** The last look: `id` when that review still covers the pull request as it is now, else null (and why is logged). */
  const confirmed = async id => {
    const now = await moved();
    if (now) {
      log(`::notice title=No covering review::PR #${context.pr} ${now} before this run ended, so review ${id} is not reported as covering it.`);
      return null;
    }
    if (await covering(id)) return id;
    log(`::notice title=No covering review::Review ${id} no longer stands for this head, base and hunks (it was dismissed or replaced), so no review is reported as covering it.`);
    return null;
  };
  /**
   * Everything that follows a review that is on the pull request, in an order no local failure
   * can change: the dismissals and the last look first, always; then the step summary, written
   * even when those failed; then the outputs. A failure here is not a failure to post and must
   * not read as one. Each error says what happened to the review and what failed after it, and
   * carries `published` (the review's id) and `stage`: 'github' for a request to GitHub,
   * 'summary' and 'output' for the two files.
   * @param {number} id @param {boolean} postedNow
   * @param {(reviewId: number | null) => { outcome: string, skipped: boolean, reviewId: number | null }} facts
   * @param {string | null} summary the step summary to append, or null for none
   */
  const afterPublication = async (id, postedNow, facts, summary) => {
    const was = `Review ${id} ${postedNow ? 'was posted' : 'was found already posted, and reused,'} on PR #${context.pr}.`;
    /** @type {number | null} */
    let reviewId = null;
    /** @type {{ dismissed: number[], left: number[], unplaced: number[] } | null} */
    let reconciled = null;
    /** @type {unknown} */
    let failed = null;
    try {
      reconciled = await reconcile(id);
      reviewId = await confirmed(id);
    } catch (failure) {
      failed = failure;
    }
    /** @type {unknown} */
    let summaryFailed = null;
    if (summary !== null && env.GITHUB_STEP_SUMMARY) {
      try {
        writeFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`, { flag: 'a' });
      } catch (failure) {
        summaryFailed = failure;
      }
    }
    const unwritten = summaryFailed ? `The step summary could not be written: ${reason(summaryFailed)}` : '';
    if (failed) {
      throw Object.assign(new Error(`${was} A later request then failed, while this run was dismissing the reviews it supersedes or confirming that it stands, ` +
        `so no review id is reported: ${reason(failed)}${unwritten ? ` ${unwritten}` : ''}`),
      { stage: 'github', published: id, status: /** @type {ReviewFailure} */ (failed)?.status, cause: failed });
    }
    const done = `${was} ${account(/** @type {NonNullable<typeof reconciled>} */ (reconciled), reviewId)}`;
    // Both files can fail. The outputs' failure is the one raised, and the summary's is added to it.
    const written = finish(facts(reviewId), { before: done, after: unwritten ? ` ${unwritten}` : '', published: id });
    if (summaryFailed) throw Object.assign(new Error(`${done}${unwritten}`), { stage: 'summary', published: id, cause: summaryFailed });
    return written;
  };
  if (standing) {
    // This snapshot's review is already there. Posting again would double it; stopping here would
    // leave the blocks it superseded standing if the run that posted it failed before dismissing them.
    log(`Nothing posted: the newest review on PR #${context.pr} (review ${standing.id}) already read hunks ${doc.hunkHash} of this head, against this base.`);
    return afterPublication(standing.id, false, reviewId => ({ outcome: 'skipped', skipped: true, reviewId }), null);
  }
  if (doc.action === 'none') {
    log('Nothing to post: the review was skipped, and the review it was skipped for no longer stands.');
    return nothing();
  }
  const findings = doc.error ? [] : doc.findings;
  const render = inline => renderReviewBody({ hunkHash: doc.hunkHash, headSha: doc.headSha, baseSha: doc.baseSha, summary: doc.summary, findings,
    reduced: doc.reducedModes ?? [], model: doc.model, error: doc.error, runUrl: context.runUrl, inline });
  let body = render(true);
  const event = doc.error ? 'REQUEST_CHANGES' : reviewEvent(findings);
  /** One POST, with the pull request read again right before it. Null when the PR moved: nothing was sent. */
  const post = async comments => {
    const now = await moved();
    if (now) {
      log(`PR #${context.pr} ${now}: nothing posted for the reviewed snapshot.`);
      return null;
    }
    return /** @type {{ id: number }} */ (await client(`${prefix}/pulls/${context.pr}/reviews`, 'POST', { commit_id: doc.headSha, event, body, comments }));
  };
  /** @type {{ id: number } | null} */
  let posted;
  try {
    posted = await post(inlineComments(findings));
  } catch (failure) {
    // A finding on a line outside the diff (a whole-file review cites unchanged lines) is refused
    // with 422 for the whole review. The findings are in the body too; post without the inline ones.
    if (/** @type {ReviewFailure} */ (failure).status !== 422 || findings.length === 0) throw failure;
    log(`GitHub refused the inline comments (HTTP 422); posting the review with the findings in its body only.`);
    // Rendered again: a shortened body must not point at inline comments this review will not have.
    body = render(false);
    posted = await post([]);
  }
  if (posted === null) return nothing();
  assert(Number.isSafeInteger(posted?.id), 'GitHub did not return the posted review');
  const id = posted.id;
  log(`Posted ${event} review ${id} on PR #${context.pr} head ${doc.headSha}: ${doc.outcome}.`);
  // The new review stands; now, and only now, the stale blocks go.
  return afterPublication(id, true, reviewId => ({ outcome: doc.outcome, skipped: false, reviewId }), body);
}

/**
 * Both halves in one process, for a caller that accepts one job holding the provider key and a
 * write token. The result still crosses as text and through parseResult, exactly as between two
 * jobs, and the review half is still handed a client that can only read.
 * @param {{ env?: NodeJS.ProcessEnv, api?: GithubApi, review?: ReviewFn, log?: (message: string) => void }} [options]
 */
export async function runReview({ env = process.env, api = githubApi(env.GH_TOKEN), review = reviewSnapshot,
  log = message => console.log(message) } = {}) {
  const result = await produceReview({ env, api, review, log });
  return publishReview({ env, api, result: JSON.stringify(result), log });
}

/**
 * Hand the result document on: to REVIEW_RESULT_OUT (a file, always, when named) and to the
 * `result` step output when it fits MAX_RESULT_OUTPUT_BYTES. A document too large for an output is
 * not cut: the output stays empty, a warning says so, and the file holds it.
 * @param {NodeJS.ProcessEnv} env @param {object} doc @param {(line: string) => void} log
 */
export function writeResult(env, doc, log) {
  const text = JSON.stringify(doc);
  // The post half would refuse it; refusing here names the cause where it arose.
  parseResult(text);
  const file = typeof env.REVIEW_RESULT_OUT === 'string' && env.REVIEW_RESULT_OUT.trim() !== '' ? resolve(env.REVIEW_RESULT_OUT) : '';
  assert(!/[\r\n]/.test(file), 'The result file path contains a line break');
  if (file) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  if (!env.GITHUB_OUTPUT) return;
  const fits = Buffer.byteLength(text) <= MAX_RESULT_OUTPUT_BYTES;
  if (!fits) {
    log(`::warning title=Review result too large for a job output::The result is ${Math.ceil(Buffer.byteLength(text) / 1000)} KB; an output holds at most ` +
      `${MAX_RESULT_OUTPUT_BYTES / 1000} KB. The \`result\` output is empty. Pass the \`result-file\` to the post job as an artifact instead.`);
  }
  // The delimiter form, with a delimiter nothing in the document can equal: the document is one
  // line of JSON, and the delimiter is random.
  const delimiter = `result_${randomUUID()}`;
  assert(!text.includes(delimiter), 'The result delimiter collides with the result');
  writeFileSync(env.GITHUB_OUTPUT, `result<<${delimiter}\n${fits ? text : ''}\n${delimiter}\nresult_file=${file}\n`, { flag: 'a' });
}

/**
 * A step of the review: run it, then end as review-outcome.mjs decides from `required`
 * (REVIEW_REQUIRED, the action's input) and the outcome. Writes the step outputs `verdict`,
 * `provider` and `provider_class`, and returns the exit code.
 *
 * With `emitResult` (the review half on its own) it also writes the result document: the one the
 * run returned, or, when the provider could not answer a review that is not required, a document
 * saying there is nothing to post. A step that ends red writes no document.
 * @param {{ env?: NodeJS.ProcessEnv, run?: () => Promise<{ outcome: string, result?: object }>, log?: (line: string) => void, emitResult?: boolean }} [options]
 */
export async function finishJob({ env = process.env, run = () => runReview({ env }), log = line => console.error(line), emitResult = false } = {}) {
  const required = reviewRequired(env.REVIEW_REQUIRED);
  let outcome;
  let message = '';
  let result;
  /** The head and base a failed review was for, when it got far enough to know them. */
  let commits;
  try {
    const ran = await run();
    outcome = ran.outcome;
    result = ran.result;
  } catch (error) {
    commits = /** @type {{ commits?: { headSha: string, baseSha: string } }} */ (error ?? {}).commits;
    // Only an outage class may come through a thrown failure: anything else (a `clean` a bug put
    // there, null for a misconfiguration) is unknown, and red.
    const thrown = /** @type {{ providerOutcome?: unknown }} */ (error ?? {}).providerOutcome;
    outcome = typeof thrown === 'string' && PROVIDER_FAILURES.includes(thrown) ? thrown : 'unknown';
    message = String(/** @type {Error} */ (error)?.message ?? error);
  }
  const disposition = reviewDisposition({ required, outcome });
  if (emitResult && disposition.exitCode === 0) {
    // A provider failure always follows the read of the pull request, so its head and base are
    // known. Without them there is no document to write, and writeResult refuses the attempt.
    writeResult(env, result ?? nothingToPost(reviewContext(env), 'provider-unavailable', { headSha: commits?.headSha, baseSha: commits?.baseSha, outcome }), log);
  }
  if (env.GITHUB_OUTPUT) {
    writeFileSync(env.GITHUB_OUTPUT, `verdict=${disposition.verdict}\nprovider=${disposition.provider}\n` +
      `provider_class=${disposition.provider === 'refused' ? outcome : ''}\n`, { flag: 'a' });
  }
  if (disposition.annotation) {
    const report = failureReport({ disposition, outcome, message });
    for (const line of report.lines) log(line);
    if (report.summary && env.GITHUB_STEP_SUMMARY) writeFileSync(env.GITHUB_STEP_SUMMARY, report.summary, { flag: 'a' });
  }
  return disposition.exitCode;
}

/** The review half as a step: the document it produced is its result. */
export const reviewJob = ({ env = process.env, log = line => console.error(line) } = {}) => finishJob({ env, log, emitResult: true,
  run: async () => {
    const result = await produceReview({ env });
    return { outcome: result.outcome, result };
  } });

/**
 * The result document the post half was handed: REVIEW_RESULT (the text) or REVIEW_RESULT_FILE (a
 * regular file of at most MAX_RESULT_BYTES). Exactly one of them; neither, or both, is an error.
 * @param {NodeJS.ProcessEnv} env
 */
export function readResultInput(env) {
  const inline = typeof env.REVIEW_RESULT === 'string' && env.REVIEW_RESULT.trim() !== '' ? env.REVIEW_RESULT : '';
  const file = typeof env.REVIEW_RESULT_FILE === 'string' && env.REVIEW_RESULT_FILE.trim() !== '' ? env.REVIEW_RESULT_FILE : '';
  assert(!(inline && file), 'Give the review result as `result` or as `result-file`, not both');
  if (inline) return inline;
  assert(file, 'No review result was given. The review job produced none (it failed, was skipped, or its result was too large for an output).');
  let stats;
  try {
    stats = statSync(file);
  } catch {
    throw new Error('The review result file cannot be read');
  }
  assert(stats.isFile() && stats.size <= MAX_RESULT_BYTES, `The review result file is not a regular file of at most ${MAX_RESULT_BYTES} bytes`);
  return readFileSync(file, 'utf8');
}

/**
 * The post half as a step. Any failure is red: a document that does not validate, a GitHub error.
 * @param {{ env?: NodeJS.ProcessEnv, publish?: typeof publishReview, log?: (line: string) => void }} [options]
 */
export async function postJob({ env = process.env, publish = publishReview, log = line => console.error(line) } = {}) {
  try {
    await publish({ env, result: readResultInput(env) });
    return 0;
  } catch (error) {
    // A failure after the review was posted is titled by what failed, never as a failure to post.
    const { stage, published } = /** @type {{ stage?: string, published?: number }} */ (error ?? {});
    const title = stage === 'output' ? 'PR review outputs not written' : stage === 'summary' ? 'PR review posted, step summary not written'
      : published ? 'PR review posted, publication not confirmed' : 'PR review not posted';
    log(`::error title=${title}::${String(/** @type {Error} */ (error)?.message ?? error).replace(/[\r\n]+/g, ' ').slice(0, 1500)}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const fail = error => {
    console.error(`::error title=PR review failed::${String(error?.message ?? error).replace(/[\r\n]+/g, ' ').slice(0, 1500)}`);
    process.exitCode = 1;
  };
  const mode = process.argv[2];
  if (mode === SCAN_FLAG) streamBlobFacts(process.argv.slice(3));
  else if (mode === 'review') reviewJob().then(code => { process.exitCode = code; }, fail);
  else if (mode === 'post') postJob().then(code => { process.exitCode = code; }, fail);
  else {
    console.error('usage: node review-read-only.mjs review|post');
    process.exitCode = 2;
  }
}
