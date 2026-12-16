import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * `actions/pr-review-read-only` is the surface a consumer wires up, and its whole
 * point is a split: the half that holds the provider key cannot write to the
 * pull request, and the half that can write holds no key. The engine tests
 * prove that of the scripts. These prove the MANIFEST keeps it: which step is
 * bound which secret, that nothing is interpolated into script text, that the
 * action checks nothing out, and that the guide a second repository would
 * follow says what the manifest does.
 *
 * The manifest is read as text, like the other contract tests here: this
 * repository has no YAML parser and does not add one for a test.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...rel: string[]) => readFileSync(path.join(repoRoot, ...rel), 'utf8');
const yml = read('actions', 'pr-review-read-only', 'action.yml');
const driver = read('engine', 'review-read-only.mjs');
const guide = read('docs', 'CONSUMER-GUIDE.md');

const meta = yml.slice(0, yml.search(/^runs:/m));
const inputsBlock = meta.slice(meta.search(/^inputs:/m), meta.search(/^outputs:/m));
const outputsBlock = meta.slice(meta.search(/^outputs:/m));
const names = (block: string) => [...block.matchAll(/^ {2}([a-z][a-z0-9-]*):/gm)].map((m) => m[1]);

type Step = { name: string; text: string; env: Record<string, string>; run: string; id?: string; condition?: string };

/**
 * EVERY step of the composite, each with its `env:` map and the text it runs. A step is an item of
 * the `steps:` sequence whatever key it starts with: one that begins `- id:` or `- uses:` is a
 * step like one that begins `- name:`, and is counted and checked like it. Anything in the
 * sequence that is not part of an item makes this throw, so nothing in it goes unread.
 */
function steps(manifest: string = yml): Step[] {
  const at = manifest.search(/^ {2}steps:\n/m);
  if (at === -1) throw new Error('the manifest has no steps sequence');
  const items: string[][] = [];
  for (const line of manifest.slice(at).split('\n').slice(1)) {
    if (/^ {4}- \S/.test(line)) items.push([`      ${line.slice(6)}`]);
    else if (line.trim() === '' || (/^ {6}/.test(line) && items.length > 0)) items.at(-1)?.push(line);
    // A comment between two steps, at the depth of the items themselves, is part of neither.
    else if (/^ {4}#/.test(line)) continue;
    else throw new Error(`a line of the steps sequence belongs to no step: ${line}`);
  }
  return items.map((lines) => {
    const text = lines.join('\n');
    const env: Record<string, string> = {};
    const envAt = lines.findIndex((l) => /^ {6}env:\s*$/.test(l));
    if (envAt > -1) {
      for (const line of lines.slice(envAt + 1)) {
        const pair = /^ {8}([A-Z_]+): (.*)$/.exec(line);
        if (!pair) break;
        env[pair[1]] = pair[2];
      }
    }
    const runAt = lines.findIndex((l) => /^ {6}run: /.test(l));
    let run = '';
    if (runAt > -1) {
      const first = lines[runAt].replace(/^ {6}run: /, '');
      if (first.trim() === '|') {
        const block: string[] = [];
        for (const line of lines.slice(runAt + 1)) {
          if (line.trim() !== '' && !line.startsWith('        ')) break;
          block.push(line.slice(8));
        }
        run = block.join('\n');
      } else {
        run = first;
      }
    }
    return {
      name: /^ {6}name: (.*)$/m.exec(text)?.[1].trim() ?? '',
      text,
      env,
      run,
      id: /^ {6}id: (\S+)$/m.exec(text)?.[1],
      condition: /^ {6}if: (.*)$/m.exec(text)?.[1],
    };
  });
}

const all = steps();
const check = all.find((s) => s.name === 'Check the mode')!;
const review = all.find((s) => s.name === 'Review')!;
const post = all.find((s) => s.name === 'Post')!;

const scratch = mkdtempSync(path.join(tmpdir(), 'review-action-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('actions/pr-review-read-only: the manifest', () => {
  it('is a composite action of exactly three steps: the mode check, the review half, the post half', () => {
    expect(yml).toMatch(/^runs:\n {2}using: composite$/m);
    expect(all.map((s) => s.name)).toEqual(['Check the mode', 'Review', 'Post']);
    expect([review.id, post.id]).toEqual(['review', 'post']);
    for (const step of all) expect(step.text, step.name).toMatch(/^ {6}shell: bash$/m);
  });

  it('reads the whole step sequence: a step that starts with another key is still a step', () => {
    // The checks below count the steps and read each one's script. A step they could not see
    // would be a step nothing checks.
    for (const extra of [
      '    - id: quiet\n      shell: bash\n      run: echo "${{ inputs.github-token }}"\n',
      '    - uses: actions/checkout@v4\n      with:\n        ref: ${{ github.head_ref }}\n',
      '    - shell: bash\n      name: Late name\n      run: |\n        echo "${{ inputs.result }}"\n',
    ]) {
      const seen = steps(`${yml.trimEnd()}\n${extra}`);
      expect(seen).toHaveLength(all.length + 1);
      expect(seen.at(-1)!.text).toContain('${{');
    }
    expect(steps(yml.trimEnd() + '\n    - shell: bash\n      name: Late name\n      run: |\n        echo "${{ inputs.result }}"\n').at(-1))
      .toMatchObject({ name: 'Late name', run: 'echo "${{ inputs.result }}"\n' });
    // A line in the sequence that belongs to no step is refused, not skipped.
    expect(() => steps(`${yml.trimEnd()}\n  post: cleanup.js\n`)).toThrow(/belongs to no step/);
    // Every step of the real manifest has a name and a script, and uses no other action.
    for (const step of all) {
      expect(step.name, step.text).not.toBe('');
      expect(step.text, step.name).toMatch(/^ {6}run: /m);
      expect(step.text, step.name).not.toMatch(/^ {6}uses:/m);
    }
  });

  it('makes the caller choose the mode: required, with no default', () => {
    const mode = inputsBlock.slice(inputsBlock.indexOf('  mode:'), inputsBlock.indexOf('  pr-number:'));
    expect(mode).toMatch(/^ {4}required: true$/m);
    expect(mode).not.toMatch(/^ {4}default:/m);
    // The split is the documented way to run it, and the description says what `single` costs.
    expect(mode.replace(/\s+/g, ' ')).toContain('holds the provider key and a write token together');
  });

  it('declares the inputs and outputs a consumer is told about, and no others', () => {
    expect(names(inputsBlock)).toEqual(['mode', 'pr-number', 'github-token', 'openrouter-api-key', 'openrouter-model', 'openrouter-fallback-model',
      'llm-max-time', 'prompt-file', 'required', 'generated-paths', 'reviewer-logins', 'result', 'result-file']);
    expect(names(outputsBlock)).toEqual(['result', 'result-file', 'verdict', 'provider', 'provider-class', 'outcome', 'skipped', 'review-id']);
    // Only the pull request and the mode are required: one `uses:` step adopts it.
    const required = [...inputsBlock.matchAll(/^ {2}([a-z][a-z0-9-]*):(?:(?!^ {2}[a-z]).|\n)*?^ {4}required: true$/gm)].map((m) => m[1]);
    expect(required).toEqual(['mode', 'pr-number']);
  });

  it('wires every output to a step output the driver writes', () => {
    const wired = [...outputsBlock.matchAll(/value: \$\{\{ steps\.([a-z]+)\.outputs\.([a-z_]+) \}\}/g)].map((m) => [m[1], m[2]]);
    expect(wired).toEqual([['review', 'result'], ['review', 'result_file'], ['review', 'verdict'], ['review', 'provider'],
      ['review', 'provider_class'], ['post', 'outcome'], ['post', 'skipped'], ['post', 'review_id']]);
    // The names the driver writes to GITHUB_OUTPUT. A renamed one would leave the action's output empty.
    for (const written of ['`result<<${delimiter}', 'result_file=${file}', 'verdict=${disposition.verdict}', 'provider=${disposition.provider}',
      'provider_class=${', 'outcome=${facts.outcome}', 'skipped=${facts.skipped', 'review_id=${facts.reviewId']) {
      expect(driver, written).toContain(written);
    }
  });

  it('names the pull request by number only: head, base and text are never inputs', () => {
    expect(names(inputsBlock).filter((name) => /sha|ref|title|body|author|repo/.test(name))).toEqual([]);
    expect(review.env.REVIEW_PR_NUMBER).toBe('${{ inputs.pr-number }}');
    expect(post.env.REVIEW_PR_NUMBER).toBe('${{ inputs.pr-number }}');
  });
});

describe('actions/pr-review-read-only: least privilege', () => {
  it('never checks anything out and uses no other action', () => {
    expect(yml).not.toMatch(/^\s+(- )?uses:/m);
    expect(yml).not.toMatch(/git (checkout|switch|worktree|clone|pull)|npm |pnpm |yarn /);
  });

  it('interpolates nothing into script text: every value reaches a script through env', () => {
    for (const step of all) {
      expect(step.run, `${step.name} has a run script`).not.toBe('');
      expect(step.run, `${step.name} interpolates an expression into its script`).not.toMatch(/\$\{\{/);
    }
    // The two halves are one fixed command each.
    expect(review.run).toBe('node "${ACTION_PATH}/../../engine/review-read-only.mjs" review');
    expect(post.run).toBe('node "${ACTION_PATH}/../../engine/review-read-only.mjs" post');
    for (const step of [review, post]) expect(step.env.ACTION_PATH).toBe('${{ github.action_path }}');
  });

  it('binds the provider key on the review step alone', () => {
    expect(review.env.OPENROUTER_API_KEY).toBe('${{ inputs.openrouter-api-key }}');
    expect(Object.keys(post.env).sort()).toEqual(['ACTION_PATH', 'GH_TOKEN', 'REVIEW_BOT_LOGINS', 'REVIEW_PR_NUMBER', 'REVIEW_RESULT', 'REVIEW_RESULT_FILE']);
    expect(post.text).not.toMatch(/openrouter|OPENROUTER|prompt|PR_REVIEW_/);
    // The mode check learns only WHETHER a key was given.
    expect(check.env).toEqual({ REVIEW_MODE: '${{ inputs.mode }}', HAS_PROVIDER_KEY: "${{ inputs.openrouter-api-key != '' }}" });
    expect(yml).not.toMatch(/secrets\./);
  });

  it('runs each half only in its own mode, and both in `single`', () => {
    expect(review.condition).toBe("${{ inputs.mode == 'review' || inputs.mode == 'single' }}");
    expect(post.condition).toBe("${{ inputs.mode == 'post' || inputs.mode == 'single' }}");
    expect(check.condition).toBeUndefined();
    // In `post` mode the document is the caller's; in `single` it is the review step's file.
    expect(post.env.REVIEW_RESULT).toBe("${{ inputs.mode == 'post' && inputs.result || '' }}");
    expect(post.env.REVIEW_RESULT_FILE).toBe("${{ inputs.mode == 'post' && inputs.result-file || steps.review.outputs.result_file }}");
    expect(review.env.REVIEW_RESULT_OUT).toBe('${{ runner.temp }}/pr-review-read-only/result.json');
  });

  it('keeps the advisory tier off: only the paid tier may issue a verdict', () => {
    expect(review.env.PR_REVIEW_CROSS_PROVIDER).toBe("'false'");
    const wrapper = read('engine', 'review-provider.sh');
    expect(wrapper).toMatch(/^export GITHUB_MODELS_TOKEN=''$/m);
    expect(wrapper).toMatch(/^export AUTOMERGE_AUTHORS=''$/m);
    expect(wrapper).toMatch(/^export PR_REVIEW_LIBRARY_MODE=1$/m);
  });

  it('hands each script the names it actually reads', () => {
    // A renamed variable turns an input into configuration that does nothing.
    const engine = read('engine', 'pr-review.sh');
    for (const name of ['OPENROUTER_API_KEY', 'OPENROUTER_MODEL', 'OPENROUTER_FALLBACK_MODEL', 'PR_REVIEW_LLM_MAX_TIME', 'PR_REVIEW_CROSS_PROVIDER']) {
      expect(Object.keys(review.env), name).toContain(name);
      expect(engine, name).toContain(name);
    }
    for (const name of ['GH_TOKEN', 'REVIEW_PR_NUMBER', 'REVIEW_PROMPT_FILE', 'REVIEW_REQUIRED', 'REVIEW_GENERATED_PATHS', 'REVIEW_BOT_LOGINS', 'REVIEW_RESULT_OUT']) {
      expect(Object.keys(review.env), name).toContain(name);
      expect(driver, name).toMatch(new RegExp(`env\\.${name}\\b`));
    }
    for (const name of ['REVIEW_RESULT', 'REVIEW_RESULT_FILE']) expect(driver, name).toMatch(new RegExp(`env\\.${name}\\b`));
    // Empty model and budget inputs keep the engine's defaults: it reads them with a fallback.
    expect(engine).toMatch(/: "\$\{OPENROUTER_MODEL:=/);
    expect(engine).toMatch(/\$\{PR_REVIEW_LLM_MAX_TIME:-\d+\}/);
  });

  it('defaults `required` to true and leaves every optional input empty', () => {
    const defaults = Object.fromEntries([...inputsBlock.matchAll(/^ {2}([a-z][a-z0-9-]*):(?:(?!^ {2}[a-z]).|\n)*?^ {4}default: (.*)$/gm)].map((m) => [m[1], m[2]]));
    expect(defaults.required).toBe("'true'");
    delete defaults.required;
    expect(Object.keys(defaults).sort()).toEqual(['generated-paths', 'github-token', 'llm-max-time', 'openrouter-api-key', 'openrouter-fallback-model',
      'openrouter-model', 'prompt-file', 'result', 'result-file', 'reviewer-logins']);
    for (const [name, value] of Object.entries(defaults)) expect(value, name).toBe("''");
  });
});

describe('actions/pr-review-read-only: the mode check, run as the runner runs it', () => {
  const script = path.join(scratch, 'check-mode.sh');
  writeFileSync(script, check.run);
  const run = (mode: string, hasKey = 'false') => spawnSync('bash', [script.replaceAll('\\', '/')],
    { encoding: 'utf8', env: { ...process.env, REVIEW_MODE: mode, HAS_PROVIDER_KEY: hasKey } });

  it('accepts the three modes', () => {
    for (const [mode, hasKey] of [['review', 'true'], ['review', 'false'], ['single', 'true'], ['post', 'false']]) {
      const res = run(mode, hasKey);
      expect(res.status, `${mode} ${res.stdout}`).toBe(0);
      expect(res.stdout).toBe('');
    }
  });

  it('refuses a mode it does not know, instead of ending green having done nothing', () => {
    for (const mode of ['', 'Review', 'both', 'post ', 'review;post', 'verdict']) {
      const res = run(mode);
      expect(res.status, JSON.stringify(mode)).toBe(1);
      expect(res.stdout).toBe("::error::mode must be 'review', 'post' or 'single'.\n");
    }
  });

  it('refuses to run the post half with a provider key', () => {
    const res = run('post', 'true');
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/^::error::mode 'post' was given openrouter-api-key\./);
  });
});

describe('actions/pr-review-read-only: the CI self-test', () => {
  const ci = read('.github', 'workflows', 'ci.yml');

  it('runs the action through a real `uses:`, once on a document with nothing to post and once on one it must refuse', () => {
    const uses = [...ci.matchAll(/^ {6}- id: ([a-z-]+)\n(?: {8}continue-on-error: true\n)? {8}uses: \.\/actions\/pr-review-read-only\n {8}with:\n {10}mode: post\n {10}pr-number: '1'\n {10}result: '(.*)'$/gm)];
    expect(uses.map((m) => m[1])).toEqual(['review-nothing', 'review-refused']);
    // Neither is handed a secret or a token of its own.
    for (const use of uses) expect(use[0]).not.toMatch(/secrets\.|github-token|openrouter/);
    // The refused document is the passing one with ONE field added, so it can only be refused for
    // that field: a check for unknown fields that stopped working would let it through.
    const [control, refused] = uses.map((use) => use[2]);
    expect(control.endsWith(`"action":"none","outcome":"skipped","reason":"draft","headSha":"${'a'.repeat(40)}","baseSha":"${'b'.repeat(40)}"}`)).toBe(true);
    expect(refused).toBe(`${control.slice(0, -1)},"event":"APPROVE"}`);
    // Both, run as the action runs them, with no network, git or token.
    const post = (result: string) => spawnSync(process.execPath, [path.join(repoRoot, 'engine', 'review-read-only.mjs'), 'post'], { encoding: 'utf8',
      env: { PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot ?? '', GITHUB_REPOSITORY: 'o/r', REVIEW_PR_NUMBER: '1',
        REVIEW_RESULT: result.replace('${{ github.repository }}', 'o/r') } });
    const passed = post(control);
    expect(passed.status, passed.stderr).toBe(0);
    const failed = post(refused);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('::error title=PR review not posted::The review result does not have exactly the expected fields');
    expect(ci).toMatch(/^ {6}- id: review-refused\n {8}continue-on-error: true$/m);
    expect(ci).not.toMatch(/^ {6}- id: review-nothing\n {8}continue-on-error/m);
  });

  it('is followed by a step that still asserts what came back', () => {
    // With its body replaced by `true`, CI would pass on an action that did nothing.
    const at = ci.indexOf("- name: Check the read-only review's post half");
    expect(at).toBeGreaterThan(ci.indexOf('id: review-refused'));
    const step = ci.slice(at);
    expect(step).not.toMatch(/^ +(if|continue-on-error):/m);
    for (const wiring of [
      'NOTHING_OUTCOME: ${{ steps.review-nothing.outputs.outcome }}',
      'NOTHING_SKIPPED: ${{ steps.review-nothing.outputs.skipped }}',
      'NOTHING_REVIEW_ID: ${{ steps.review-nothing.outputs.review-id }}',
      'REFUSED_STEP: ${{ steps.review-refused.outcome }}',
      'REFUSED_OUTCOME: ${{ steps.review-refused.outputs.outcome }}',
    ]) expect(step, wiring).toContain(wiring);
    const body = step.slice(step.search(/^ +run: \|$/m)).split('\n').map((l) => l.trim());
    for (const assertion of ['set -euo pipefail', 'test "$NOTHING_OUTCOME" = "skipped"', 'test "$NOTHING_SKIPPED" = "true"',
      'test -z "$NOTHING_REVIEW_ID"', 'test "$REFUSED_STEP" = "failure"', 'test -z "$REFUSED_OUTCOME"']) {
      expect(body, `the CI self-test lost: ${assertion}`).toContain(assertion);
    }
  });

  it('runs in a job whose token is read-only', () => {
    expect(ci).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(ci).not.toMatch(/pull-requests: write/);
  });
});

describe('actions/pr-review-read-only: the guide a second repository would follow', () => {
  const at = guide.indexOf('## The read-only review');
  const section = guide.slice(at, guide.indexOf('\n## ', at + 1));
  const flat = section.replace(/\s+/g, ' ');

  it('has a section, and the README names the action', () => {
    expect(at).toBeGreaterThan(-1);
    expect(section.length).toBeGreaterThan(3000);
    expect(read('README.md')).toContain('`actions/pr-review-read-only`');
  });

  /** One job of the example workflow, by its id. */
  const job = (id: string) => {
    const start = section.indexOf(`  ${id}:\n`);
    expect(start, `the example has a ${id} job`).toBeGreaterThan(-1);
    const rest = section.slice(start + id.length + 4);
    const end = rest.search(/^ {2}[a-z-]+:\n|^```/m);
    return rest.slice(0, end);
  };

  it('shows the split as the way to adopt it: two jobs, each with only what it needs', () => {
    const reviewJob = job('review');
    const postJob = job('review-post');
    // The job that calls the model cannot write; the job that writes has no key.
    expect(reviewJob).toMatch(/permissions:\n {6}contents: read\n {6}pull-requests: read\n/);
    expect(reviewJob).not.toMatch(/write/);
    expect(reviewJob).toContain('mode: review');
    expect(reviewJob).toContain('openrouter-api-key: ${{ secrets.OPENROUTER_API_KEY }}');
    expect(postJob).toMatch(/permissions:\n {6}pull-requests: write\n/);
    expect(postJob).not.toMatch(/contents:|secrets\.|openrouter/i);
    expect(postJob).toContain('mode: post');
    expect(postJob).toContain('needs: [review]');
    expect(postJob).toContain('result: ${{ needs.review.outputs.result }}');
    // The result reaches the post job as a job output of the review job.
    expect(reviewJob).toContain('result: ${{ steps.review.outputs.result }}');
    expect(section).toMatch(/^permissions: \{\}$/m);
  });

  it('pins by full commit SHA and never checks the pull request head out', () => {
    const pins = [...section.matchAll(/uses: SeriousGeese\/ci-tooling\/actions\/pr-review-read-only@(\S+)/g)].map((m) => m[1]);
    expect(pins.length).toBeGreaterThanOrEqual(3);
    for (const pin of pins) expect(pin).toBe('<full');
    expect(flat).toMatch(/full commit SHA/i);
    // The one checkout shown takes the prompt from the base, without credentials.
    const checkouts = [...section.matchAll(/uses: actions\/checkout@[^\n]*\n {8}with:\n((?: {10}.*\n)+)/g)].map((m) => m[1]);
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]).toContain('ref: ${{ github.event.pull_request.base.sha }}');
    expect(checkouts[0]).toContain('persist-credentials: false');
    expect(section).not.toMatch(/pull_request\.head\.(sha|ref)|pull_request_target/);
  });

  it('documents every input and every output the manifest declares, and nothing it does not', () => {
    const cells = (heading: string) => {
      const table = section.slice(section.indexOf(heading));
      const rows = table.slice(0, table.indexOf('\n\n')).split('\n').slice(2);
      return rows.flatMap((row) => [...row.split('|')[1].matchAll(/`([a-z][a-z0-9-]*)`/g)].map((m) => m[1]));
    };
    expect(cells('| input | half | meaning |').sort()).toEqual([...names(inputsBlock)].sort());
    expect(cells('| output | from | meaning |').sort()).toEqual([...names(outputsBlock)].sort());
  });

  it('serialises the runs of one pull request, and says why', () => {
    // The post half reads the pull request before each write, and a read and a write are still
    // two requests: overlapping runs for one pull request must not happen.
    const example = section.slice(section.indexOf('```yaml'), section.indexOf('```\n', section.indexOf('```yaml') + 7));
    expect(example).toMatch(/^concurrency:\n {2}group: pr-review-\$\{\{ github\.event\.pull_request\.number \}\}\n {2}cancel-in-progress: false$/m);
    for (const claim of [
      'Keep the `concurrency:` group.',
      'writes nothing more once the head or the base is no longer the one that was reviewed',
      'finds its review already posted, posts nothing, and finishes the dismissals before it reports success',
      'recorded against a commit that is not the current head',
      'The marker counts only as the exact first line of the body',
    ]) expect(flat, claim).toContain(claim);
  });

  it('has a trust model, near the example, that says what is supported and what the split does not prove', () => {
    const at = section.indexOf('### Trust model');
    expect(at).toBeGreaterThan(section.indexOf('### Adopting it: two jobs'));
    expect(at).toBeLessThan(section.indexOf('### Your own prompt'));
    const model = section.slice(at, section.indexOf('\n### ', at + 1)).replace(/\s+/g, ' ');
    const points: Record<string, string[]> = {
      // 1. Same-repository pull requests are supported, and can replace the action: the defence is the caller's.
      supported: [
        'Pull requests from branches of the calling repository, opened by people who already have write access to it.',
        'such a pull request can edit the calling workflow',
        'It can replace this action with anything, or add a step that reads the provider key or uses the write token.',
        'This action cannot defend against that',
        'who may push to the repository, and a required human review of every change under `.github/workflows/`, for example through code owners',
        // What that review does and does not control.
        'A required review decides what may be merged. It does not decide what runs',
        'as soon as the branch is pushed and before anyone has approved it',
        'everyone who can push a branch to the repository is trusted with both',
      ],
      // 2. Fork pull requests get no secrets and a read-only token: what the action then does.
      forks: [
        'They are not supported, and the example skips them with an `if:` on the `review` job',
        'GitHub withholds secrets from a fork\'s pull request and gives its jobs a read-only token',
        // The failure is stated only for a run that needs the model; the others are named.
        'what happens depends on whether the run needs the model',
        'When it does, the review half has no provider key',
        'the `review` job fails with `verdict: error`, whatever `required` says, and the post job does not run',
        'When it does not (a draft, a closed pull request, a review that already covers the snapshot, or a pull request refused before the model is asked',
        'the `review` job ends green and the post job runs with a token that cannot write',
        'Either way nothing is posted and nothing is dismissed.',
        'A skipped job counts as passing where GitHub requires a check',
      ],
      // 3. What the post half bounds, and what it does not prove.
      guarantee: [
        '*Where it writes:* the one pull request named by its own `pr-number`',
        'the head and base it reads again before each write',
        '*What it posts:* one review, as COMMENT or REQUEST_CHANGES, with a body it renders itself.',
        '*What it dismisses:* this reviewer\'s own REQUEST_CHANGES on an earlier commit',
        'It does not prove the verdict is honest.',
        'can fabricate findings, block a pull request, report a clean review, choose a skip, or put arbitrary text into the review',
        'it is the same trust as running the review and the post in one job',
        'Before each dismissal it reads that review again and stops, with a notice, if it was dismissed or replaced in the meantime.',
        'A block GitHub records against no valid commit is left standing and named in a notice.',
        // Equivalence across heads is the producer's word.
        'It cannot check that the digest is the digest of that diff',
        'therefore rests on the review half\'s digest and verdict',
      ],
      // 4. A gate needs evidence that the current head was reviewed, not only the absence of a block.
      gate: [
        'A gate that requires the review must not pass merely because no review blocks.',
        'A pull request that was never reviewed has no blocking review either, and neither has one whose base changed after it was reviewed.',
        'This action ships no gate; the gate is yours.',
        '1. the `review-post` job succeeded: not failed, and not skipped;',
        '2. its `review-id` output is not empty.',
        // The two assertions are a fragment, and the text says they are not a gate.
        '**The fragment alone is not a gate.**',
        'both assertions hold while the pull request is blocked',
        'They also keep holding after the review they name is dismissed.',
        // The live checks, as requirements.
        'require all three of these at the moment it decides',
        '3. **The pull request is open, and its head and base are still the ones that were reviewed.**',
        '4. **The review `review-id` names is the covering review.**',
        // Several logins are one reviewer: the author is any of them, and a block under any of them counts.
        'its author is one of the reviewer\'s logins (every login in `reviewer-logins`, or the workflow\'s own when that input is empty)',
        'its state is `COMMENTED`',
        'GitHub records it against the pull request\'s current head commit',
        'its first line is the marker',
        'the marker\'s `base=` field is the pull request\'s current base commit',
        'the marker\'s `hunks=` digest is the `hunkHash` of the review job\'s `result`',
        '5. **No review by any of the reviewer\'s logins stands in `CHANGES_REQUESTED` with a marker as its first line.**',
        'Every login, not only the author of the review in check 4',
        'a block posted under one of them stands while a clean review under another is named',
        'Any marker, with or without a `base=` field, and whatever head, base or hunks it records',
        // The gate job runs whatever its dependencies did, and names both jobs it reads.
        'It runs whatever happened to the jobs before it, with `if: always()` on the job or an equivalent',
        'a required job that is skipped because a dependency failed or was skipped counts as passing',
        '`review-post` for these two, and `review` as well for the `result` that check 4 below reads',
        'Read the pull request\'s reviews to the last page',
        // What the output is evidence of, and how a decision ages.
        '`review-id` is evidence, not a guarantee.',
        'the post job\'s last two reads, one of the pull request and then one of the review',
        'A green run with an empty `review-id` is not a review.',
        'What it records is what those two reads saw.',
        'The gate\'s decision ages too.',
        'requiring branches to be up to date before merging',
        // Dismissing a permanent refusal does not satisfy a required review.
        'Dismissing it clears that block. It does not satisfy this gate',
        'a re-run on the same snapshot posts the same refusal again',
        'a refused pull request needs a change that can be reviewed',
        'The alternative is a rule of your own, written into your gate',
      ],
    };
    for (const [point, claims] of Object.entries(points)) for (const claim of claims) expect(model, `${point}: ${claim}`).toContain(claim);
    // It names no trigger the design does not use as a way out.
    expect(model).not.toMatch(/pull_request_target|workflow_run/);
    // What it says of the code is what the code does.
    expect(driver).toContain("export const NO_POST_REASONS = Object.freeze(['not-open', 'draft', 'already-reviewed', 'provider-unavailable']);");
    for (const reason of ['not-open', 'draft', 'already-reviewed', 'provider-unavailable']) expect(model, reason).toContain(`\`${reason}\``);
    // The gate's job in the section reads the post job's result and its review id, and nothing weaker.
    // The two assertions are shown as a fragment of a step, never as a job that can pass by itself.
    const raw = section.slice(at, section.indexOf('\n### ', at + 1));
    const blocks = [...raw.matchAll(/```yaml\n([\s\S]*?)```/g)].map((match) => match[1]);
    expect(blocks).toHaveLength(1);
    const [fragment] = blocks;
    expect(fragment.split('\n')[0]).toBe('        # A fragment for a step inside your own gate job. It is not a gate.');
    expect(fragment).toContain('POST_RESULT: $' + '{{ needs.review-post.result }}');
    expect(fragment).toContain('REVIEW_ID: $' + '{{ needs.review-post.outputs.review-id }}');
    expect(fragment).toContain('[ "$POST_RESULT" = "success" ] || exit 1\n');
    expect(fragment).toContain('[ -n "$REVIEW_ID" ] || exit 1\n');
    // It does not end on the assertions: its last lines say what is still owed.
    expect(fragment.trimEnd().split('\n').slice(-2).join(' ').replace(/\s+#? ?/g, ' ').trim())
      .toBe('...then the three live checks below. Without them this passes while a request for changes stands.');
    // No job at all: no job key, no runner, no steps list, nothing named a gate job.
    expect(fragment).not.toMatch(/^ {2}[\w-]+:\s*$/m);
    expect(fragment).not.toMatch(/runs-on:|steps:|needs:|permissions:|if: always/);
    expect(section).not.toMatch(/^\s*review-gate:/m);
    expect(fragment).not.toMatch(/verdict/);
    expect(driver).toMatch(/outcome=\(clean\|findings\|unreviewed\)\(\?: base=\(\[a-f0-9\]\{40\}\)\)\? -->/);
    expect(model).not.toContain('No review by that login');
    expect(model).not.toContain('the publisher\'s login');
    // The action itself takes several logins as one reviewer, which is why the gate must.
    expect(yml.slice(yml.indexOf('  reviewer-logins:'), yml.indexOf('  result:')).replace(/\s+/g, ' ')).toMatch(/logins/);
    expect(driver).toContain("assert(named.length <= 10 && named.every(login =>");
    // Both paths that report an id confirm it first.
    expect(driver).toMatch(/await reconcile\(id\);\n {6}reviewId = await confirmed\(id\);/);
    expect(driver).toContain("return afterPublication(id, true, reviewId => ({ outcome: doc.outcome, skipped: false, reviewId }), body);");
    expect(driver).toContain("return afterPublication(standing.id, false, reviewId => ({ outcome: 'skipped', skipped: true, reviewId }), null);");
    expect(driver).toContain('`Reviewed head: ${headSha}`');
    expect(read('engine', 'review-outcome.mjs')).toContain("return { exitCode: 1, annotation: 'error', verdict: 'error', provider: '' };");
    expect(read('engine', 'review-outcome.mjs')).toContain("export const REQUIRED_REVIEW_VERDICTS = Object.freeze(['approved', 'changes-requested', 'skipped']);");
  });

  it('the example triggers on a base change, skips forks, and hands the gate the review id', () => {
    const example = section.slice(section.indexOf('```yaml'), section.indexOf('```\n', section.indexOf('```yaml') + 7));
    expect(example).toMatch(/^ {4}types: \[opened, synchronize, reopened, ready_for_review, edited\]$/m);
    expect(example.replace(/\s+#? ?/g, ' ')).toContain('`edited` covers a change of the base branch, which pushes nothing. The action does not use the event\'s payload for it: it reads the base and the head from the API.');
    // Forks are skipped on the job that everything else needs.
    expect(example).toMatch(/^ {2}review:\n {4}# Not for pull requests from forks: see "Trust model" below\.\n {4}if: github\.event\.pull_request\.head\.repo\.full_name == github\.repository$/m);
    expect(example).toMatch(/^ {2}review-post:\n {4}needs: \[review\]$/m);
    // The post job exposes the review id of its post step.
    const post = example.slice(example.indexOf('  review-post:'));
    expect(post).toContain('    outputs:\n      review-id: $' + '{{ steps.post.outputs.review-id }}\n');
    expect(post).toMatch(/^ {6}- id: post\n {8}uses: SeriousGeese\/ci-tooling\/actions\/pr-review-read-only@/m);
    expect(yml).toContain('value: $' + '{{ steps.post.outputs.review_id }}');
    const described = yml.slice(yml.indexOf('  review-id:'), yml.indexOf('runs:')).replace(/\s+/g, ' ');
    expect(described).toContain('Not empty exactly when the post half\'s last two reads, one of the pull request and then one of the review, found a review by this reviewer standing for the head, base and reviewed hunks');
    expect(described).toContain('including for a draft, a closed pull request and a provider outage');
    expect(described).toContain('It records what those reads saw, not what is true later: a gate checks again when it decides.');
    expect(flat).toContain('| `review-id` | post | Not empty exactly when the post half\'s last two reads found a review by this reviewer standing for the head, base and reviewed hunks');
    expect(flat).toContain('It records what those reads saw; a gate checks again when it decides.');
    // The order the text names is the order of the code: the pull request, then the review.
    expect(driver).toMatch(/const confirmed = async id => \{\n {4}const now = await moved\(\);[\s\S]{0,400}?if \(await covering\(id\)\) return id;/);
    expect(driver).toContain('let cut = { clip: 300, summary: 2000 };');
  });

  it('says what a read followed by a write leaves open, what is reused, and what a shortened review holds', () => {
    for (const claim of [
      // The residual race, and who closes it.
      'The group orders runs of this workflow and nothing else.',
      'A push, or a maintainer dismissing a review, can still land between a read and the write that follows it',
      'That residual race is why a gate reads the covering review again itself',
      // The stale-head claim, qualified.
      'The post half sends nothing once it has read a head or base that is not the document\'s',
      'A push that lands after that read and before the write is not excluded',
      // Reuse needs head, base and hunks; a marker without a base is never reused.
      'A new head or another base is reviewed again, even when its hunks are the same.',
      'Only one that stands, that GitHub records against the current head, and whose marker names the current base and the same digest of the reviewed hunks.',
      'A review whose marker records no base, from a revision of this action before it did, is never reused: the pull request is reviewed once more.',
      // Dismissal needs a full commit id.
      'a block with none, or a malformed one, cannot be shown to be superseded, so it is left standing and a notice names it',
      // A shortened review.
      'each rationale and each action is clipped to 300 characters (code points), with an ellipsis',
      'The body says how many findings of each kind it holds and how many it left out.',
      'the body-only review that follows a refusal has the clipped text alone',
      'Text that is in neither the body nor an inline comment is kept nowhere else.',
      // A refusal dismissed by hand, pointed at from the top of the section.
      'Dismissing it removes the block and nothing more: see "Dismissing a refusal by hand"',
      // The aggregate cap.
      'That cap is a limit of its own and applies on both sides: the review job refuses to write a larger document, and the post job refuses to read one.',
      'It can be reached before any single field exceeds its own limit',
    ]) expect(flat, claim).toContain(claim);
    expect(flat).not.toContain('or post for a head that is no longer the head');
    expect(flat).not.toContain('more than a review with the most findings allowed can need');
    expect(flat).not.toMatch(/rebase or a re-run costs no model call/);
    // The cap is enforced where the guide says: on the write and on the read.
    expect(driver.match(/MAX_RESULT_BYTES/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it('has migration notes: the verdict is decided before the post, an empty one is no pass, the prompt is generic', () => {
    const at = section.indexOf('### Moving from a driver of your own');
    expect(at).toBeGreaterThan(-1);
    const notes = section.slice(at, section.indexOf('\n### ', at + 1)).replace(/\s+/g, ' ');
    for (const claim of [
      '`verdict` is decided before anything is posted',
      // The gate's rule is stated once, in the trust model, and pointed at from here.
      'What a gate has to require is in "Trust model" above, under "What a gate must check".',
      'An empty `verdict` is not a pass',
      'nothing about review receipts',
      '`REVIEW_ENGINE` and `REVIEW_BASH` in the job\'s environment select nothing',
    ]) expect(notes, claim).toContain(claim);
    // What the notes say of the code is what the code does.
    const outcome = read('engine', 'review-outcome.mjs');
    expect(outcome).toContain("export const REQUIRED_REVIEW_VERDICTS = Object.freeze(['approved', 'changes-requested', 'skipped']);");
    expect(driver).not.toMatch(/env\.REVIEW_ENGINE|env\.REVIEW_BASH/);
    expect(read('engine', 'review-provider.sh')).not.toMatch(/\$\{?REVIEW_ENGINE/);
    expect(read('engine', 'review-read-only-prompt.md')).toContain('Current GitHub Actions platform facts');
  });

  it('states the limits the code enforces: the prompt, the output and the result file', () => {
    expect(driver).toContain('export const MAX_PROMPT_BYTES = 120_000;');
    expect(section).toContain('Your prompt, at most 120,000 bytes.');
    expect(driver).toContain('export const MAX_RESULT_BYTES = 4_000_000;');
    expect(flat).toContain('A file may hold up to 4,000,000 bytes');
    expect(flat).not.toMatch(/no limit/i);
  });

  it('states the three least-privilege properties and the limits of what may be trusted', () => {
    for (const claim of [
      'It never checks out or runs the pull request\'s code.',
      'The step that calls the model needs no write token.',
      'Secrets arrive through `env:`.',
      'No child process is handed the GitHub token',
      'the workflow file itself comes from the pull request',
      'Judge the commit, not the pull request',
      'count `refused`, `quota` and `provider-error` only',
      'The post job trusts the review job\'s decision, not its shape.',
      'It never reads "no result" as "nothing to post".',
      'it does not ship the check that fails while one stands',
    ]) expect(flat, claim).toContain(claim);
  });

  it('says only what the code does: the marker, the output bound and the outage classes are the driver\'s own', () => {
    expect(driver).toContain("export const REVIEW_MARKER = '<!-- seriousgeese-pr-review:v2';");
    expect(section).toContain('`<!-- seriousgeese-pr-review:v2 ...`');
    expect(driver).toContain('export const MAX_RESULT_OUTPUT_BYTES = 100_000;');
    expect(flat).toContain('larger than about 100 KB');
    const outcome = read('engine', 'review-outcome.mjs');
    expect(outcome).toContain("export const OUTAGE_CLASSES = Object.freeze(['refused', 'quota', 'provider-error']);");
    // The verdicts the guide lists are the ones the decision can produce.
    for (const verdict of ['approved', 'changes-requested', 'skipped', 'no-verdict-not-required', 'no-verdict', 'error']) {
      expect(section, verdict).toContain(`\`${verdict}\``);
      expect(outcome, verdict).toContain(`'${verdict}'`);
    }
  });
});

describe('actions/pr-review-read-only: what it adds to the public surface', () => {
  it('lists the one prompt file, not every Markdown file that could ever sit beside it', () => {
    const surface = JSON.parse(read('public-surface.json')) as { paths: string[] };
    expect(surface.paths).toContain('engine/review-read-only-prompt.md');
    expect(surface.paths.filter((entry) => /^engine\/.*\.md$/.test(entry))).toEqual(['engine/review-read-only-prompt.md']);
  });
});
