import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { checkConfigChange, checkRange, checkTree, hashName, matchesPath, scanText } from '../../scripts/check-public-surface.mjs';

// Findings are assembled at run time, so this file does not itself trip the check.
const at = (user, host) => [user, host].join('@');
const join = (...p) => p.join('');
const config = { paths: ['a.txt', 'docs/*.md'], publicRepositories: ['ci-tooling'], privateNameHashes: [hashName('secretproj'), hashName('two-part')] };
const scan = (text) => scanText(text, { where: 'f', ...config });

const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function repo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'public-surface-'));
  dirs.push(dir);
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', `user.email=${at('t', 'example.com')}`, '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
  git('init', '-q');
  const write = (f, s) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), s); };
  return { dir, git, write };
}

describe('paths', () => {
  it('matches within one segment only', () => {
    expect(matchesPath('docs/*.md', 'docs/a.md')).toBe(true);
    expect(matchesPath('docs/*.md', 'docs/x/a.md')).toBe(false);
    expect(matchesPath('a.txt', 'axtxt')).toBe(false);
  });
  it('rejects a tracked file nobody listed, and a symlink', () => {
    const { dir, git, write } = repo();
    write('a.txt', 'hi\n'); write('hooks/new.mjs', 'x\n');
    git('add', '-A');
    expect(checkTree(config, dir)).toEqual(['hooks/new.mjs: not in public-surface.json']);
    git('rm', '-rqf', 'hooks', 'a.txt');
    symlinkSync('/etc/hostname', path.join(dir, 'a.txt')); git('add', '-A');
    expect(checkTree(config, dir)).toEqual(['a.txt: not a regular file']);
  });
});

describe('configuration changes', () => {
  const before = { publicRepositories: ['a'], privateNameHashes: ['x', 'y'] };
  const only = (...names) => async (r) => names.includes(r);
  it('allows adding a name, and listing a repository that is public', async () => {
    expect(await checkConfigChange(before, { publicRepositories: ['a', 'b'], privateNameHashes: ['y', 'x', 'z'] }, only('b'))).toEqual([]);
  });
  it('refuses removing a name, and listing a repository that is not public', async () => {
    expect(await checkConfigChange(before, { publicRepositories: ['a'], privateNameHashes: ['x'] }, only())).toEqual(['public-surface.json: a private name was removed']);
    expect(await checkConfigChange(before, { publicRepositories: ['a', 'b'], privateNameHashes: ['x', 'y'] }, only())).toEqual(['public-surface.json: a newly listed repository is not public']);
  });
});

describe('content', () => {
  it.each([
    ['email', at('someone', 'mail.test')],
    ['unix home', join('/ho', 'me/someone/x')],
    ['windows home', join('C:\\Us', 'ers\\someone')],
    ['private address', join('192.', '168.1.4')],
    ['tailnet host', join('box.tail1.ts', '.net')],
    ['tracker ID', join('abc', '-x1y2z')],
    ['unlisted repository', join('Serious', 'Geese/other-repo')],
    ['private name', 'the SecretProj deploy'],
    ['private name inside a word', 'fix/secretproj-12'],
    ['hyphenated private name', 'x-two-part-y'],
  ])('finds %s', (_, text) => { expect(scan(text)).toHaveLength(1); });

  it.each([
    'plain prose, utf-8, ubuntu-22, node-22', at('bot', 'users.noreply.github.com'), at('support', 'github.com'), at('noreply', 'anthropic.com'), 'git@github.com:o/r', 'SeriousGeese/ci-tooling/actions/x@abc',
    'SeriousGeese/ci-tooling.git', at('t', 'example.com'), '8.8.8.8', 'projection, secret project',
  ])('allows %s', (text) => { expect(scan(text)).toEqual([]); });

  // Assembled at run time so this file does not trip the rule itself.
  const host = join('claude', '.ai');
  it.each([
    ['the session trailer', join('Claude-', 'Session: https://', host, '/code/session_01AbCdEf')],
    ['the other session id prefix', join('https://', host, '/code/cse_Example123')],
    ['a chat link', join('see https://', host, '/chat/0a1b2c3d-4e5f')],
    ['a bare host', join('at ', host, '/code/session_01AbCdEf today')],
    ['www and port 443', join('https://www.', host, ':443/code/session_01AbCdEf')],
    ['mixed case inside Markdown', join('[run](HTTPS://', 'Claude.AI', '/Code/Session_01AbCdEf?x=1)')],
  ])('finds a work-session link: %s', (_, text) => { expect(scan(text)).toEqual(['f:1: a work-session link']); });

  it.each([
    ['a share link', join('https://', host, '/share/0a1b2c3d')],
    ['the product page', 'https://claude.com/claude-code'],
    ['the documentation', 'https://docs.claude.com/en/docs'],
    ['a look-alike host', join('https://example-', host, '/chat/demo')],
    ['a subdomain', join('https://evil.', host, '/chat/demo')],
    ['the host with no session route', join('https://', host, '/code')],
  ])('allows %s', (_, text) => { expect(scan(text)).toEqual([]); });

  it('never prints what it matched', () => {
    expect(scan(at('someone', 'mail.test')).join()).not.toContain('someone');
  });
  it('accepts an acknowledgement with a reason, on that line only', () => {
    const bad = join('192.', '168.1.4');
    expect(scan(`${bad} # public-ok: documentation example address`)).toEqual([]);
    expect(scan(`${bad} # public-ok:`)).toHaveLength(1);
    expect(scan(`# public-ok: documentation example address\n${bad}`)).toHaveLength(1);
  });
});

describe('a commit range', () => {
  it('finds text that a later commit removed, and text in messages', () => {
    const { dir, git, write } = repo();
    write('a.txt', 'one\n'); git('add', '-A'); git('commit', '-qm', 'first');
    const base = git('rev-parse', 'HEAD').trim();
    write('a.txt', `one\n${join('192.', '168.1.4')}\n`); write('extra.txt', 'x\n'); git('add', '-A'); git('commit', '-qm', 'for secretproj');
    write('a.txt', 'one\n'); git('rm', '-qf', 'extra.txt'); git('add', '-A'); git('commit', '-qm', 'clean');
    expect(checkTree(config, dir)).toEqual([]);
    const found = checkRange(config, `${base}..HEAD`, dir);
    expect(found).toHaveLength(3);
    expect(found.join('\n')).toMatch(/message.*a private name[\s\S]*private network address[\s\S]*extra\.txt: not in/);
  });

  it('finds a work-session link in a commit message trailer, naming the commit', () => {
    const { dir, git, write } = repo();
    write('a.txt', 'one\n'); git('add', '-A'); git('commit', '-qm', 'first');
    const base = git('rev-parse', 'HEAD').trim();
    write('a.txt', 'two\n'); git('add', '-A');
    const trailers = join('Co-Authored-By: Bot <', at('noreply', 'anthropic.com'), '>\nClaude-', 'Session: https://claude', '.ai/code/session_01AbCdEf');
    git('commit', '-q', '-m', 'change a', '-m', trailers);
    const sha = git('rev-parse', '--short', 'HEAD').trim();
    expect(checkTree(config, dir)).toEqual([]);
    const found = checkRange(config, `${base}..HEAD`, dir);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(sha);
    expect(found[0]).toMatch(/message:\d+: a work-session link$/);
  });

  it('reads the message of a merge commit, even when every other commit is clean', () => {
    const { dir, git, write } = repo();
    write('a.txt', 'one\n'); git('add', '-A'); git('commit', '-qm', 'first');
    const base = git('rev-parse', 'HEAD').trim();
    git('checkout', '-qb', 'side'); write('a.txt', 'two\n'); git('add', '-A'); git('commit', '-qm', 'side change');
    git('checkout', '-q', '-'); write('b.txt', 'x\n'); git('add', '-A'); git('commit', '-qm', 'main change');
    git('merge', '-q', '--no-ff', 'side', '-m', 'merge side', '-m', join('Claude-', 'Session: https://claude', '.ai/code/session_01AbCdEf'));
    const merge = git('rev-parse', '--short=12', 'HEAD').trim();
    const found = checkRange({ ...config, paths: ['a.txt', 'b.txt'] }, `${base}..HEAD`, dir);
    expect(found).toEqual([`commit ${merge} message:3: a work-session link`]);
  });
});
