import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * `actions/engine` has one job: tell a caller where `engine/` is. A wrong answer
 * is worse than no answer, because the caller's driver then fails far from the
 * cause. So the step's script is taken out of the manifest and RUN, against this
 * checkout and against trees that are missing what it promises.
 *
 * The trees laid out below have the shape the runner gives a remote action,
 * `<download root>/actions/engine/action.yml`, which is also the shape of a
 * local `uses: ./actions/engine`. Both put the engine two levels up.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = path.join(repoRoot, 'actions', 'engine', 'action.yml');
const yml = readFileSync(manifest, 'utf8');

/** The body of the single `run: |` block, with its indentation removed. */
function runScript(): string {
  const lines = yml.split('\n');
  const start = lines.findIndex((l) => /^\s+run: \|\s*$/.test(l));
  expect(start, 'action.yml has a `run: |` block').toBeGreaterThan(-1);
  const indent = lines[start].match(/^\s*/)![0].length + 2;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && line.match(/^\s*/)![0].length < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

const scratch = mkdtempSync(path.join(tmpdir(), 'engine-path-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let runs = 0;

/** Runs the step as the runner would: ACTION_PATH in, GITHUB_OUTPUT out. */
function locate(actionPath: string) {
  const outputFile = path.join(scratch, `output-${runs++}`);
  writeFileSync(outputFile, '');
  const scriptFile = path.join(scratch, 'step.sh');
  writeFileSync(scriptFile, runScript());
  const res = spawnSync('bash', [scriptFile.replaceAll('\\', '/')], {
    env: { ...process.env, ACTION_PATH: actionPath, GITHUB_OUTPUT: outputFile },
    encoding: 'utf8',
  });
  return { ...res, output: readFileSync(outputFile, 'utf8') };
}

/** Writes `content` at `rel` under `root`, creating the directories. */
function put(root: string, rel: string, content = ''): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), content);
}

/** A download root holding the action, plus whatever `files` names. */
function tree(name: string, files: string[]): string {
  const root = path.join(scratch, name);
  const actionDir = path.join(root, 'actions', 'engine');
  mkdirSync(actionDir, { recursive: true });
  copyFileSync(manifest, path.join(actionDir, 'action.yml'));
  for (const rel of files) put(root, rel);
  return actionDir;
}

// Windows grants no symlink privilege by default and allows no line break in a
// file name, so the cases that need either cannot be laid out there.
const posixOnly = process.platform === 'win32';

describe('actions/engine', () => {
  it('needs no inputs and wires its one output to the step that sets it', () => {
    // A required input would break the one-line `uses:` this action exists for.
    expect(yml).not.toMatch(/^inputs:/m);
    expect(yml).toMatch(/^runs:\n {2}using: composite$/m);
    const outputs = yml.slice(yml.indexOf('outputs:'), yml.indexOf('runs:'));
    expect([...outputs.matchAll(/^ {2}([a-z][a-z0-9-]*):/gm)].map((m) => m[1])).toEqual(['path']);
    const stepId = outputs.match(/value: \$\{\{ steps\.([a-z-]+)\.outputs\.path \}\}/)?.[1];
    expect(stepId, 'outputs.path reads a step output').toBeTruthy();
    expect(yml).toMatch(new RegExp(`^\\s+id: ${stepId}$`, 'm'));
  });

  it('reads the action path the way the other actions do', () => {
    expect(yml).toMatch(/^\s+ACTION_PATH: \$\{\{ github\.action_path \}\}$/m);
    expect(yml).toMatch(/^\s+shell: bash$/m);
  });

  it('outputs the real engine directory of this checkout', () => {
    const res = locate(path.join(repoRoot, 'actions', 'engine'));
    expect(res.status, res.stderr).toBe(0);
    const lines = res.output.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith('path=')).toBe(true);
    const out = lines[0].slice('path='.length);

    expect(path.isAbsolute(out)).toBe(true);
    // Normalised: the caller appends `/pr-review.sh`, and `..` segments in a
    // path that reaches a log or an error message hide where it points.
    // Components, not substrings: `release..candidate` is a legal directory.
    expect(out.split(/[\\/]/)).not.toContain('..');
    expect(out.endsWith('/')).toBe(false);
    expect(realpathSync(out)).toBe(realpathSync(path.join(repoRoot, 'engine')));
    // What a caller is told to build from it.
    expect(existsSync(`${out}/pr-review.sh`)).toBe(true);
    expect(existsSync(`${out}/llm-canary.sh`)).toBe(true);
  });

  it('gives the same answer for a remote-shaped download root', () => {
    // A path with a space in it, because a self-hosted runner's work directory
    // is whatever its operator chose.
    const actionDir = tree('remote root/owner/repo/0123abc', ['engine/pr-review.sh']);
    const res = locate(actionDir);
    expect(res.status, res.stderr).toBe(0);
    const out = res.output.trim().slice('path='.length);
    expect(realpathSync(out)).toBe(realpathSync(path.resolve(actionDir, '..', '..', 'engine')));
  });

  it('fails with a message, and sets no path, when there is no engine directory', () => {
    const res = locate(tree('no-engine', []));
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/^::error::No engine directory/m);
    expect(res.output).toBe('');
  });

  it('fails with a message, and sets no path, when the engine has no pr-review.sh', () => {
    const res = locate(tree('partial-engine', ['engine/ci-lib.sh']));
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/^::error::The engine directory .* has no pr-review\.sh/m);
    expect(res.output).toBe('');
  });

  it.skipIf(posixOnly)('returns the engine beside the REAL action when its directory is a symlink', () => {
    // A repository that vendors this one and symlinks `actions/engine` to the
    // vendored copy, while having an `engine/` directory of its own. The
    // existence checks follow the symlink; a textual `cd` would not, and would
    // hand back the wrong directory after checking the right one.
    const root = path.join(scratch, 'symlinked');
    const vendored = path.join(root, 'vendor', 'tooling');
    put(root, 'engine/pr-review.sh', 'not the engine\n');
    put(vendored, 'engine/pr-review.sh', 'the engine\n');
    put(vendored, 'actions/engine/action.yml');
    mkdirSync(path.join(root, 'actions'));
    symlinkSync(path.join(vendored, 'actions', 'engine'), path.join(root, 'actions', 'engine'));

    const res = locate(path.join(root, 'actions', 'engine'));
    expect(res.status, res.stderr).toBe(0);
    const out = res.output.trim().slice('path='.length);
    expect(out).toBe(realpathSync(path.join(vendored, 'engine')));
    expect(readFileSync(`${out}/pr-review.sh`, 'utf8')).toBe('the engine\n');
  });

  for (const [what, br] of [
    ['a line feed', '\n'],
    ['a carriage return', '\r'],
  ] as const) {
    it.skipIf(posixOnly)(`refuses an action path containing ${what}, without printing it`, () => {
      // `marker=1` after the break is what would become a second output record.
      const actionDir = tree(`first${br}marker=1`, ['engine/pr-review.sh']);
      const res = locate(actionDir);
      expect(res.status).toBe(1);
      expect(res.output).toBe('');
      expect(res.stdout).toBe('::error::The action path contains a line break. No path was set.\n');
      expect(res.stderr).not.toContain('marker');
    });

    it.skipIf(posixOnly)(`refuses a RESOLVED path containing ${what}, without printing it`, () => {
      // The action path itself is clean; the symlink leads somewhere that is not.
      const real = tree(`real${br}marker=1`, ['engine/pr-review.sh']);
      const root = path.join(scratch, `clean-${br === '\n' ? 'lf' : 'cr'}`);
      mkdirSync(path.join(root, 'actions'), { recursive: true });
      symlinkSync(real, path.join(root, 'actions', 'engine'));

      const res = locate(path.join(root, 'actions', 'engine'));
      expect(res.status).toBe(1);
      expect(res.output).toBe('');
      expect(res.stdout).toBe(
        '::error::The resolved engine path contains a line break. No path was set.\n',
      );
      expect(res.stderr).not.toContain('marker');
    });
  }

  it.skipIf(posixOnly)('refuses a resolved path that ENDS in a line feed', () => {
    // Command substitution drops trailing line feeds, so without care the
    // script would emit a clean-looking path to a directory that does not exist.
    const root = path.join(scratch, 'trailing');
    put(root, 'engine-real\n/pr-review.sh');
    mkdirSync(path.join(root, 'actions', 'engine'), { recursive: true });
    symlinkSync(path.join(root, 'engine-real\n'), path.join(root, 'engine'));

    const res = locate(path.join(root, 'actions', 'engine'));
    expect(res.status).toBe(1);
    expect(res.output).toBe('');
    expect(res.stdout).toMatch(/^::error::The resolved engine path contains a line break/);
  });

  it('is run by CI, in a step that still asserts the path it returns', () => {
    // The cases above run the script; only a real `uses:` proves the manifest
    // loads and the output reaches the next step. That proof is the assertions
    // in the step AFTER the action: with its body replaced by `true`, CI would
    // pass on an empty output. So each assertion is required, as a line of its
    // own, in the step that receives the output.
    const ci = readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
    const use = ci.match(/^ +- id: ([a-z-]+)\n +uses: \.\/actions\/engine\n/m);
    expect(use, 'ci.yml runs ./actions/engine with a step id').toBeTruthy();
    const id = use![1];

    const after = ci.slice(use!.index! + use![0].length);
    const steps = after.split(/^ {6}- /m).slice(1);
    const check = steps.find((s) => s.includes(`steps.${id}.outputs.path`));
    expect(check, 'a later step receives the output').toBeTruthy();
    expect(check).toMatch(
      new RegExp(`^ +ENGINE_PATH: \\$\\{\\{ steps\\.${id}\\.outputs\\.path \\}\\}$`, 'm'),
    );
    expect(check).not.toMatch(/^ +(if|continue-on-error):/m);
    const body = check!.slice(check!.search(/^ +run: \|$/m));
    for (const assertion of [
      'set -euo pipefail',
      'test -n "$ENGINE_PATH"',
      'test -f "${ENGINE_PATH}/pr-review.sh"',
      'test "$ENGINE_PATH" = "${GITHUB_WORKSPACE}/engine"',
    ]) {
      expect(
        body.split('\n').map((l) => l.trim()),
        `the CI self-test lost: ${assertion}`,
      ).toContain(assertion);
    }
  });

  it('is the documented way to use the engine as a library', () => {
    const guide = readFileSync(path.join(repoRoot, 'docs', 'CONSUMER-GUIDE.md'), 'utf8');
    const at = guide.indexOf('## Using the engine as a library');
    expect(at).toBeGreaterThan(-1);
    const section = guide.slice(at, guide.indexOf('\n## ', at + 1));
    expect(section).toContain('ci-tooling/actions/engine@');
    expect(section).toContain('steps.engine.outputs.path');
    expect(section).toMatch(/full commit SHA/i);
    // The update only happens for a consumer that turned the ecosystem on.
    expect(section).toMatch(/`github-actions` ecosystem enabled/);
  });
});
