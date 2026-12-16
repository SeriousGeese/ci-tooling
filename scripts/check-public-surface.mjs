#!/usr/bin/env node
// Fails when something that looks internal is about to become public here.
// What it checks, how to acknowledge a finding, and how to bypass: docs/PUBLIC-SURFACE.md.
//
//   node scripts/check-public-surface.mjs                  tracked files
//   node scripts/check-public-surface.mjs --range A..B     plus those commits' messages and added lines
//   node scripts/check-public-surface.mjs --base REV       plus what that revision's configuration forbids changing
//   PR_TITLE / PR_BODY in the environment                  plus the pull request's own text
//   node scripts/check-public-surface.mjs --hash NAME      the privateNameHashes entry for NAME
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ACK = /\bpublic-ok:\s*\S.{9,}/;
const SALT = 'ci-tooling public surface v1:';

/** Obfuscation, not secrecy: it keeps a name out of this file's text; it does not resist guessing. */
export const hashName = (name) => createHash('sha256').update(SALT + name.toLowerCase()).digest('hex').slice(0, 32);

/** `*` matches within one path segment. No `**`: an entry must say how deep it goes. */
export function matchesPath(pattern, file) {
  const re = pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
  return new RegExp(`^${re}$`).test(file);
}

const SHAPES = [
  ['an email address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
    (m) => /@(?:users\.)?noreply\.github\.com$|@noreply\.anthropic\.com$|@(?:[a-z0-9-]+\.)*example\.(?:com|org|net)$|^git@github\.com$|^noreply@anthropic\.com$|^support@github\.com$/i.test(m)],
  ['a personal home path', /(?:\/home\/|\/Users\/|[A-Za-z]:[\\/]+Users[\\/]+)[A-Za-z0-9._-]+/g,
    (m) => /[\\/](?:user|runner|linuxbrew|example|alice|bob|\.+)$/i.test(m)],
  ['a private network address', /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/g, () => false],
  ['an internal host name', /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:ts\.net|lan|internal|home\.arpa)\b/gi, () => false],
  ['a tracker ID', /\b[A-Za-z]{2,8}-(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[a-z0-9]{5}\b/g, () => false],
  // A link to an AI work session, such as the session trailer a coding agent adds to its commits
  // by default: the address identifies a work session. Share links are a deliberate act and are
  // not matched. The host must be exactly that host (optionally `www.` and port 443).
  ['a work-session link', /(?<![\w.-])(?:www\.)?claude\.ai(?::443)?\/(?:code\/(?:session_|cse_)|chat\/)[A-Za-z0-9_-]+/gi, () => false],
];

/** Findings for one piece of text. A line carrying `public-ok: <reason>` is acknowledged. */
export function scanText(text, { where, publicRepositories = [], privateNameHashes = [] }) {
  const hashes = new Set(privateNameHashes);
  const publicRepos = new Set(publicRepositories.map((r) => r.toLowerCase()));
  const found = [];
  String(text).split(/\r?\n/).forEach((line, i) => {
    if (ACK.test(line)) return;
    const add = (what) => found.push(`${where}:${i + 1}: ${what}`);
    for (const [what, re, allowed] of SHAPES) {
      for (const [m] of line.matchAll(re)) if (!allowed(m)) { add(what); break; }
    }
    for (const [, repo] of line.matchAll(/\bSeriousGeese\/([A-Za-z0-9._-]+)/gi)) {
      if (!publicRepos.has(repo.replace(/(?:\.git|\.)$/i, '').toLowerCase())) { add('a repository not listed as public'); break; }
    }
    if (!hashes.size) return;
    for (const [word] of line.matchAll(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g)) {
      // Every run of hyphen-joined parts, so `name-123` and `x-name` are both seen.
      const parts = word.split('-');
      const hit = parts.some((_, a) => parts.some((__, b) => b >= a && hashes.has(hashName(parts.slice(a, b + 1).join('-')))));
      if (hit) { add('a private name'); break; }
    }
  });
  return found;
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });

export function checkTree(config, root) {
  const found = [];
  for (const entry of git('-C', root, 'ls-files', '-s', '-z').split('\0').filter(Boolean)) {
    const [meta, file] = entry.split('\t');
    if (!config.paths.some((p) => matchesPath(p, file))) {
      found.push(`${file}: not in public-surface.json`);
      continue;
    }
    if (!meta.startsWith('100')) { found.push(`${file}: not a regular file`); continue; }
    if (file === 'pnpm-lock.yaml') continue;
    found.push(...scanText(readFileSync(path.join(root, file), 'utf8'), { where: file, ...config }));
  }
  return found;
}

/** Text a merge would publish even if the final tree is clean: each commit's message, paths and added lines. */
export function checkRange(config, range, root) {
  const found = [];
  // Every commit's message, merges included: a merge can carry text no other commit has.
  for (const sha of git('-C', root, 'rev-list', range).split('\n').filter(Boolean)) {
    found.push(...scanText(git('-C', root, 'show', '-s', '--format=%B', sha), { where: `commit ${sha.slice(0, 12)} message`, ...config }));
  }
  // Paths and added lines of the non-merge commits only, as before.
  for (const sha of git('-C', root, 'rev-list', '--no-merges', range).split('\n').filter(Boolean)) {
    const at = sha.slice(0, 12);
    const files = git('-C', root, 'diff-tree', '--no-commit-id', '--root', '-r', '-z', '--name-only', '--diff-filter=d', sha).split('\0').filter(Boolean);
    for (const file of files) {
      if (!config.paths.some((p) => matchesPath(p, file))) { found.push(`commit ${at}: ${file}: not in public-surface.json`); continue; }
      if (file === 'pnpm-lock.yaml') continue;
      const added = git('-C', root, 'show', '--format=', '--unified=0', '--no-color', '--no-ext-diff', sha, '--', file)
        .split('\n').filter((l) => /^\+(?!\+\+ )/.test(l)).map((l) => l.slice(1)).join('\n');
      found.push(...scanText(added, { where: `commit ${at}: ${file}, added line`, ...config }));
    }
  }
  return found;
}

/** What a change to the configuration may not do: forget a private name, or list a repository that is not public. */
export async function checkConfigChange(before, after, isPublic) {
  const found = [];
  const names = new Set(after.privateNameHashes);
  if (before.privateNameHashes.some((h) => !names.has(h))) found.push('public-surface.json: a private name was removed');
  const listed = new Set(before.publicRepositories);
  for (const repo of after.publicRepositories) {
    if (!listed.has(repo) && !(await isPublic(repo))) found.push('public-surface.json: a newly listed repository is not public');
  }
  return found;
}

/** Asked without a token, so a private repository looks like a missing one. Any other answer is an error, not a pass. */
async function isPublicRepository(repo) {
  const res = await fetch(`https://api.github.com/repos/SeriousGeese/${encodeURIComponent(repo)}`, { headers: { 'User-Agent': 'check-public-surface' } });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`could not ask whether a repository is public: HTTP ${res.status}`);
  return (await res.json()).private === false;
}

async function main(argv) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (argv[0] === '--hash') { console.log(hashName(argv[1] ?? '')); return 0; }
  const config = JSON.parse(readFileSync(path.join(root, 'public-surface.json'), 'utf8'));
  const found = checkTree(config, root);
  const at = argv.indexOf('--range');
  if (at !== -1) found.push(...checkRange(config, argv[at + 1], root));
  const base = argv.indexOf('--base');
  if (base !== -1) {
    const before = JSON.parse(git('-C', root, 'show', `${argv[base + 1]}:public-surface.json`));
    found.push(...await checkConfigChange(before, config, isPublicRepository));
  }
  for (const [name, where] of [['PR_TITLE', 'pull request title'], ['PR_BODY', 'pull request description']]) {
    if (process.env[name]) found.push(...scanText(process.env[name], { where, ...config }));
  }
  // The matched text is never printed: this log is public too.
  if (!found.length) { console.log('public surface: ok'); return 0; }
  console.error([...new Set(found)].join('\n'));
  console.error(`\n${found.length} finding(s). This repository is PUBLIC. Move internal content to the private agent-tooling\nrepository, or acknowledge a line that is meant to be public. How: docs/PUBLIC-SURFACE.md`);
  return 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main(process.argv.slice(2)));
