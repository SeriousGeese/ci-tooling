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

/** The steps of the composite, each with its `env:` map and the text it runs. */
function steps(): Step[] {
  const body = yml.slice(yml.search(/^ {2}steps:/m));
  return body.split(/^ {4}- name: /m).slice(1).map((text) => {
    const lines = text.split('\n');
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
      name: lines[0].trim(),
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
    expect(uses[0][2]).toContain('"action":"none","outcome":"skipped"');
    expect(uses[1][2]).toContain('"event":"APPROVE"');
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

  it('states the three least-privilege properties and the limits of what may be trusted', () => {
    for (const claim of [
      'It never checks out or runs the pull request\'s code.',
      'The step that calls the model needs no write token.',
      'Secrets arrive through `env:`.',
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
