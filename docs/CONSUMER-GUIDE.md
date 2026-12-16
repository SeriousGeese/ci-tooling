# Consuming the shared PR auto-review engine

This repo holds one PR auto-review engine, shared by `repo-a`, `PromptCI` and
`repo-b`. Before it existed each repo carried its own fork — 3226, 1559
and 2160 lines, with only 19 functions common to all three and only 7 of those
identical. Fixes did not propagate: repo-a landed ~74 changes to its copy in 90 days
while PromptCI's sat frozen for three weeks, failing every run.

## Why this repo is public

GitHub does **not** allow a public repository to consume workflows or composite
actions from a private one. `PromptCI` is public, so a shared repo that serves all
three has to be public too.

This costs no new exposure: `PromptCI/scripts/pr-review.sh` has always been
world-readable. Secrets live in GitHub Secrets and never in this repo, and the
product-specific material — each repo's `review-prompt.md` — stays in that repo.

## What stays in your repo

| Path | Why |
|---|---|
| `scripts/review-prompt.md` | Product knowledge. Each repo's names its own terms; PromptCI's names detector determinism. Reaches the engine via `SYSTEM_PROMPT_FILE`. |
| `.cicd/quality-gates.sh` | Your build. Read from the **PR head**, not from a pinned CICD ref — see below. |
| `.cicd/config.env` | Feature flags and required-check identity. |
| `.github/workflows/pr-auto-review.yml` | ~60 lines: triggers, `concurrency`, `permissions`, `runs-on`, the fork guard, and one `uses:`. |

### Why the hook comes from the PR head

Everything else the engine runs comes from a pinned CICD ref, precisely so a PR
cannot edit the reviewer that decides whether it merges. `.cicd/quality-gates.sh`
is the deliberate exception: it *is* product code, and a PR that changes how the
project builds has to be reviewable as part of that PR.

## The quality-gates hook

```bash
.cicd/quality-gates.sh install   # 0 = installed | 1 = real failure | 2 = network/infra
.cicd/quality-gates.sh run       # 0 = pass | 1 = a gate failed | 2 = infra
```

On `1`, print the failure context to **stdout** — the engine feeds it back to the
model verbatim as the next iteration's input, so it must be the compiler's or test
runner's own words rather than a summary.

**Exit 2 is not a nicety.** It is how a registry outage is stopped from looking
like a code defect. The engine blocks on infra rather than merging a PR whose
review never ran — collapsing that into `fail` once merged 3 of 40 PRs over an
unrun review.

This hook is why the engine contains no package manager. repo-a's wraps `npm ci` and
jest shards; the two pnpm repos' wrap `pnpm install --frozen-lockfile` and
vitest. A contract test fails the build if `npm`/`pnpm`/`node_modules` reappears
in `engine/`.

## `.cicd/config.env`

Only `CICD_*` names are honoured, and the file is **parsed as data, never
`source`d** — `source` would hand whoever can write it arbitrary code execution
inside the reviewer.

It is read from the **BASE commit**, not the PR head. That is the opposite of
`quality-gates.sh` next to it, and deliberately so: this file names the required
checks and the feature flags, i.e. it configures the gate that decides whether
*this* PR merges. From the head, a PR author could point
`CICD_REQUIRED_CHECKS_FALLBACK` at a context that does not exist — and
`required_contexts()` **fails open**, so from there every skipped check counts as
a pass and the gate stops gating.

The consequence is the correct one: the PR that first *adds* `config.env` runs
under defaults, and the file takes effect once merged.

```sh
# The context(s) your ruleset or branch protection actually requires.
CICD_REQUIRED_CHECKS_FALLBACK=gate
CICD_STRICT_SKIPPED=false
```

What each repo sets today, and why it differs:

| repo | `CICD_REQUIRED_CHECKS_FALLBACK` | note |
|---|---|---|
| PromptCI | `ci` | one monolithic job |
| repo-b | `gate` | aggregate job over `changes`/`ci`/`e2e`/`audit` |
| repo-a | `e2e (Playwright),gate` | **both**, and neither replaces the other |

In repo-a this value is not a safety net — it is the answer on **every** run.
`required_contexts()` reads the *rulesets* endpoint, and repo-a uses classic branch
protection with its only ruleset disabled, so the lookup always returns empty and
always falls back.

`CICD_DRY_RUN` is deliberately **not** settable here. The action declares it with
a default, so a caller-passed value always wins — which is what keeps a shadow
run impossible to talk out of dry-run from the branch it is reviewing.

The per-request LLM budget is not settable here either, for the plainer reason
that its name, `PR_REVIEW_LLM_MAX_TIME`, is not a `CICD_*` name. Pass it as the
action's `llm-max-time` input instead (seconds, applied as `curl --max-time` to
every tier). Empty keeps the engine default of 180s, so forwarding a repository
variable that is not defined is safe.

### `CICD_REVIEW_SIGNAL_PATHS`: a second review for risky paths

Green CI is not enough for some paths. PromptCI saw scanner and fix-recipe PRs
merge on green CI minutes after opening, and every one needed a follow-up fix
for a wrong automatic edit. Set an extended regex over changed file paths, and a
PR that touches a match merges only once a person has vouched for its **head
commit**:

```sh
CICD_REVIEW_SIGNAL_PATHS=^packages/(core|cli)/src/
# CICD_REVIEW_SIGNAL_LABEL=reviewed   # the default
```

The signal is the `CICD_REVIEW_SIGNAL_LABEL` label, or an approving review of the
head commit from an owner, member or collaborator. Until then the engine still
reviews and waits for CI, pushes **no fixes of its own** (the signal vouches for
what a person read), and finishes `held_awaiting_review`, which stays green. A
failed lookup fails closed and goes red. Empty, the default, turns it off.

**The label must stop vouching when the head moves, and the engine cannot do that
for you.** Remove the label on every push, from a `pull_request: synchronize` job
in your own repo.

## The LLM tier chain

```
openrouter  →  cross-provider (advisory, opt-in)  →  openrouter-free
```

`openrouter-free` is always **last**: it shares a provider with the paid tier, so
it is the tier least likely to survive whatever took that one out. A test pins the
order.

Only `openrouter` may auto-apply a fix. Every other tier — including one added
later and forgotten — is advisory: its review comments, and a clean one still
merges, but a proposed fix is reported as a suggestion and never applied.

### When the paid tier does not answer

When the chain falls past `openrouter`, the engine logs one line,
`PAID TIER DID NOT ANSWER: paid tier refused (402 no credits); provider openrouter,
model <model>, status HTTP 402, error code 402`, and sets `LLM_PAID_FAILURE` to the
same text (also `paid_tier_failure` in the comment metadata). The kinds read apart:
refused (402 no credits, 401/403 key rejected, 404 model not found), rate-limited
(429), provider error (5xx), timed out (`timeout after N s`), unreachable, answered
without a usable review, not tried (no API key). It never carries the key, the
prompt or response text; the provider's error code is reduced to
`[A-Za-z0-9_.:-]`. A library-mode consumer reads `LLM_PAID_FAILURE` after
`review_llm` to word its own failure message.

`engine/llm-canary.sh` makes one tiny call to the paid tier through the same
`call_llm` and exits 0 (answered), 1 (did not: the same reason on stdout and in
`$GITHUB_OUTPUT` as `reason=`) or 2 (no key or model). Schedule it daily and open
an alert on exit 1, so an outage is known before a night of PRs.

### The cross-provider tier

Off unless the action's `cross-provider-tier` input is `'true'`. With it off, or
with none of the inputs below wired, the chain is exactly the two OpenRouter tiers.

Each review draws **one of two arms at random**. It is deliberately not an
ordered fallback: the random draw is what gives a later comparison of the two
providers a like-for-like sample. The arm that was not drawn is still tried if
the drawn one fails, so the tier fails only when both do.

| arm | inputs | needs | notes |
|---|---|---|---|
| `sasquatch` | `sasquatch-endpoint`, `sasquatch-model` | the endpoint; no credential | self-hosted; keep it on a **non-thinking** model |
| `github-models` | `github-models-token`, `github-models-model` | the workflow's `GITHUB_TOKEN` plus `permissions: models: read` | free up to a usage limit; an org that has not enabled GitHub Models answers 403 |

An arm missing its prerequisite is not in the draw at all. Empty endpoint/model
inputs keep the engine defaults, while an empty `github-models-token` leaves that
arm out — so it starts taking part the day you pass a token, with no engine
change. A 403 or an unreachable host on the drawn arm degrades to the other.

GitHub Models' free tier caps a request's input and output tokens far below a
large review, so expect big diffs to fall through to the sasquatch arm. The arm
asks for at most 4000 output tokens for the same reason.

**Which arm served is recorded** in the comment's metadata block, because a
sample that cannot be attributed is no sample:

```yaml
llm_tier: cross-provider:github-models   # the arm that SERVED
llm_arm_drawn: sasquatch                 # the arm the draw PICKED
```

The two differ exactly when the drawn arm failed and the other stepped in.
`llm_arm_drawn` is `none` for a review no cross-provider arm served.

### `CICD_STRICT_SKIPPED` — read this before adopting

`ci-status.jq` treats a `skipped` check as a **pass** unless its name is a
*required* context. The retired repo-a implementation treated **any** skipped check
as unresolved, and blocked.

**The rule is NOT "strict when the repo has no aggregate `gate` job."** That
shorthand was written here, in the action's input description, and in the test
profiles, and following it would hang PromptCI's reviewer on every single PR:
`auto-merge.yml` carries a job-level `if:` and therefore reports `skipped` on
every human-authored PR, which strict mode waits out every time.

The actual rule has two halves:

- **Strict is safe only when no check in the repo ever legitimately skips.** Ask
  whether any workflow that publishes a check carries a job-level `if:`.
- **Non-strict is safe only when the REQUIRED context itself cannot skip.**

All three repos land on `false`, by three different routes — which is the clearest
evidence available that the aggregate-gate shorthand never described the rule:

| repo | required context | why it cannot skip |
|---|---|---|
| PromptCI | `ci` | a job with no job-level `if:` |
| repo-b | `gate` | aggregate job carrying `if: always()` |
| repo-a | `e2e (Playwright)`, `gate` | `gate` is `if: always()`; the e2e context is **published** by `e2e-docs-shim.yml` on path-filtered PRs, so it is *missing*, not skipped — and `required_missing` already blocks on that |

Getting it wrong in the other direction is silent: GitHub counts a skipped
required check as **passing**.

## Rolling out: shadow mode first

`CICD_DRY_RUN=true` makes the engine review and comment exactly as normal while
being incapable of pushing, merging, applying a fix, **or dispatching a
workflow** — each guarded independently, each with its own test.

Run it beside your incumbent reviewer and **diff the two comments**. Fix what
"matches" means *before* any data arrives, or it gets decided afterwards:

**Must agree** — the verdict and its stated reason; the findings, and which got
proposed fixes; the CI classification; the metadata block (tier, model, iteration
count).

**Expected to differ, and not divergences** — `would_merge` where the incumbent
says `merged` (dry-run stops before the merge and says so honestly); and LLM
prose, since these are two non-deterministic calls to the same model. Differing
*findings* are a real divergence; differing wording is not.

### Five things that will bite, all found the hard way

1. **Name the shadow job with the `🤖 Auto-Review` prefix.** Both engines exclude
   the reviewer's own check run by exactly that prefix, and have no other way to
   tell a reviewer's check from a CI one. Outside it, the shadow's *queued* check
   reads to the incumbent as in-progress CI — so the incumbent waits for it while
   it waits for a runner. Only one direction hangs, which is what makes it easy to
   miss.
2. **Gate the comment step on `steps.review.conclusion == 'success'`, and give it
   no fallback path.** A step that *fails* sets none of the outputs the earlier
   guards read, so an `always()` here runs even when the review did not — and the
   default comment path is shared with the incumbent on the same runner. That
   posted the incumbent's review under a shadow banner, and the two "agreed"
   perfectly about a review the shadow never performed.
3. **Accept `MERGED` PRs, and check out `refs/pull/<n>/head`.** When the incumbent
   wins the runner it reviews, merges and exits before the shadow starts — and the
   PRs lost that way are exactly the ones it *merged*, so skipping them draws the
   whole comparison from the failure cases. Label those comments a degraded
   sample: the engine base-syncs against the *current* base, which has moved past
   a merged PR.
4. **Check your `permissions:` keys.** An unrecognised one does not warn — it
   *invalidates* the workflow file, and the run fails with zero jobs and no
   annotation. `administration: read` is a GitHub App scope, not an Actions
   permission, and it killed two runs that way.
5. **An empty allowlist hides every eligible-only hold.** The shadow passes
   `automerge-authors: ''` so it can never merge, which also makes every PR
   ineligible. An ineligible run finishes comment-only: it never waits on CI and
   never reaches the merge-time holds. Two of the "must agree" items, the CI
   classification and any hold your incumbent applies only before a merge, are
   then never compared at all. PromptCI's comparison showed this only because
   its incumbent's hold appeared in one comment and not in the other. List your
   incumbent's merge holds by reading its code, and confirm each one exists here
   before you flip.

Give the shadow a **narrower** `permissions:` block than the incumbent —
`contents: read`, no `actions: write`. Dry-run is a flag inside a 2000-line
script; the permissions block is the guarantee that holds even if the flag is
misread.

Then flip the real workflow over, keep the old script on disk unreferenced for
two clean weeks, and only then delete it and its tests. Rollback at any point is
reverting one workflow file.

## Pinning

Pin both actions by **full commit SHA**, and move them together — a half-updated
pair runs one action's code against another's engine:

```yaml
- uses: SeriousGeese/ci-tooling/actions/resolve-gh@<sha>  # main @ YYYY-MM-DD
- uses: SeriousGeese/ci-tooling/actions/pr-review@<sha>   # main @ YYYY-MM-DD
```

**repo-a is the exception and pins `@main` deliberately.** It authors ~74 changes per
90 days against a real 8-runner fleet, so it is the canary; making it wait for a
ci-tooling release before it can ship a fix is the single likeliest way this whole
effort gets abandoned. Its adoption test asserts the pin **is** `main` and **is
not** a SHA, so nobody "fixes" it.

That trade — velocity over pin safety — is real and is stated rather than hidden:
repo-a takes this repo's `main` unreviewed by it. It is accepted **there and nowhere
else**, precisely so one bad commit here cannot reach all three consumers at once.

## Using the engine as a library

A repository whose own driver script runs `engine/pr-review.sh` or
`engine/llm-canary.sh` does not need a second checkout of this repository. The
`actions/engine` action runs nothing; it only says where the engine directory
is:

```yaml
- id: engine
  uses: SeriousGeese/ci-tooling/actions/engine@<full sha> # vX.Y.Z
- run: node scripts/my-driver.mjs
  env:
    REVIEW_ENGINE: ${{ steps.engine.outputs.path }}/pr-review.sh
```

`path` is the absolute path of `engine/` at the same commit as the action, so
the pin on that one line is the pin on the engine. The step fails if the
directory or `pr-review.sh` is not there.

Pin a **full commit SHA** and put the version tag in the trailing comment. If
your repository has the `github-actions` ecosystem enabled in its Dependabot
configuration, Dependabot opens pull requests that update the SHA and the
comment together, so the engine stays current without a hand edit. Without
that entry nothing updates the pin. A `ref:` input to `actions/checkout` is
not updated by Dependabot either way.

The engine needs the same tools here as under `actions/pr-review`: `bash`, `jq`
and a working `gh`. Run `actions/resolve-gh` first if the driver relies on
`$GH_CLI`.

## The read-only review

`actions/pr-review-read-only` reviews a pull request with a model and posts the
result as a native pull-request review. It is a different thing from
`actions/pr-review` above: it cannot patch, push, approve or merge. It posts one
of two things, and nothing else:

- **COMMENT** when the change is clean or has only `minor` findings. They are
  listed, and repeated in a fenced JSON block that the next review reads back.
- **REQUEST_CHANGES** when a finding is `blocking`: security, data loss or
  corruption, cross-tenant data exposure, or a crash on a common path. Also
  when the pull request cannot be machine-reviewed at all (too large, a binary
  file type the base branch does not track): a maintainer then reviews by hand
  and dismisses the review with a reason.

Whether a finding blocks is derived from its severity alone, never taken from
the model. A re-review dismisses the reviewer's own REQUEST_CHANGES on an
earlier head. A head whose changed hunks match the newest review is not reviewed again, so a
rebase or a re-run costs no model call. A draft is skipped. When the reviewer
itself fails (an outage, a timeout) nothing is posted.

### Adopting it: two jobs

The action has two halves and is meant to run as two jobs, so that no job holds
both the provider key and a token that can write to the pull request:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions: {}

# One review at a time for a pull request: see "One run at a time" below.
concurrency:
  group: pr-review-${{ github.event.pull_request.number }}
  cancel-in-progress: false

jobs:
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 25
    permissions:
      contents: read
      pull-requests: read
    outputs:
      result: ${{ steps.review.outputs.result }}
      verdict: ${{ steps.review.outputs.verdict }}
      provider: ${{ steps.review.outputs.provider }}
      provider-class: ${{ steps.review.outputs.provider-class }}
    steps:
      - id: review
        uses: SeriousGeese/ci-tooling/actions/pr-review-read-only@<full sha> # vX.Y.Z
        with:
          mode: review
          pr-number: ${{ github.event.pull_request.number }}
          openrouter-api-key: ${{ secrets.OPENROUTER_API_KEY }}
          openrouter-model: ${{ vars.OPENROUTER_MODEL }}
          openrouter-fallback-model: ${{ vars.OPENROUTER_FALLBACK_MODEL }}
          llm-max-time: '540'

  review-post:
    needs: [review]
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      pull-requests: write
    steps:
      - uses: SeriousGeese/ci-tooling/actions/pr-review-read-only@<full sha> # vX.Y.Z
        with:
          mode: post
          pr-number: ${{ github.event.pull_request.number }}
          result: ${{ needs.review.outputs.result }}
```

That is a complete adoption with the built-in prompt. Pin both `uses:` lines to
the same **full commit SHA**; the pin covers the reviewer, its prompt and its
rules, because the action runs the engine files of its own revision.

| job | holds | may do | cannot do |
|---|---|---|---|
| `review` | the provider key; a token with `contents: read` and `pull-requests: read` | read the pull request, its reviews and its git objects; call the model | write anything to GitHub |
| `review-post` | a token with `pull-requests: write`; no provider key | post one review on that pull request; dismiss this reviewer's own stale REQUEST_CHANGES | call the model; approve; push; touch another pull request |

**One run at a time.** Keep the `concurrency:` group. The post half reads the
pull request again right before it posts and before each dismissal, and writes
nothing more once the head or the base is no longer the one that was reviewed.
That check and the write after it are still two requests, so two runs for the
same pull request must not overlap: the group makes the second wait for the
first. With `cancel-in-progress: false` a run is never stopped between posting
its review and dismissing the ones it supersedes. If one is interrupted there
anyway, the next run for that head finds its review already posted, posts
nothing, and finishes the dismissals before it reports success.

The runner needs `node` 20 or newer, `git`, `bash`, `jq` and `python3`, which
GitHub's hosted Ubuntu runners have. Neither job needs a checkout.

`mode: single` runs both halves in one job. That job then holds the provider key
and a write token together (in separate steps: the post step is never bound the
key). Use it only where two jobs are not worth their cost to you.

### Trust model

Read this before you make the review required. The two jobs separate the
provider key from the write token. They do not make the review trustworthy
against someone who can change the workflow that runs it.

**Which pull requests are supported.** Pull requests from branches of the
calling repository, opened by people who already have write access to it. On a
`pull_request` event the workflow file is taken from the pull request, so such
a pull request can edit the calling workflow. It can replace this action with
anything, or add a step that reads the provider key or uses the write token.
This action cannot defend against that, because it would not be the code that
runs. The defence is yours: who may push to the repository, and a required
human review of every change under `.github/workflows/`, for example through
code owners and a rule that requires their approval.

**Pull requests from forks.** GitHub withholds secrets from them and gives
their jobs a read-only token. The review half then has no provider key, which
it treats as a misconfiguration and not as an outage: the `review` job fails
with `verdict: error`, whatever `required` says. The post job does not run,
and could not write if it did. Nothing is posted and nothing is dismissed.
Pull requests opened by Dependabot are handled by GitHub the same way. If you
need reviews on fork pull requests, this action as documented here does not
provide them.

**What the post half guarantees.** It bounds three things, whatever document it
is handed:

- *Where it writes:* the one pull request named by its own `pr-number`, and
  only while the head and base it reads again before each write are the ones
  the document names.
- *What it posts:* one review, as COMMENT or REQUEST_CHANGES, with a body it
  renders itself. It cannot approve, and a document with nothing to post can
  never post.
- *What it dismisses:* this reviewer's own REQUEST_CHANGES on an earlier
  commit, and only once a review of the current head stands.

**What it does not guarantee.** It does not prove the verdict is honest. The
document is the review half's word. A review half that was subverted can
fabricate findings, block a pull request, report a clean review, choose a skip,
or put arbitrary text into the review, within the bounds above. Splitting the
jobs does not change that: it is the same trust as running the review and the
post in one job. What the split buys is narrower: the job that talks to the
model holds no token that can write, and the job that writes holds no key.

**A document with nothing to post says why.** The post half refuses one that
does not carry a `reason` from the four the review half has (`not-open`,
`draft`, `already-reviewed`, `provider-unavailable`) and the head and base it
was decided for. Only `already-reviewed` lets it write anything, namely the
dismissals an interrupted run left, and only after the head and base match the
live pull request; otherwise it posts nothing, dismisses nothing and says so in
a notice. This stops a skip from being replayed against another head. It does
not stop a subverted review half from choosing to skip.

**What a gate must check.** A gate that requires the review must not pass
merely because no review blocks. A pull request that was never reviewed has no
blocking review either. Require positive evidence for the current head: a
review by this reviewer, in the state `COMMENTED`, whose marker is its first
line and whose `Reviewed head:` line names the current head commit; or, in
the same workflow run, the `review` job succeeded with a `verdict` of
`approved`, `changes-requested` or `skipped` and the post job succeeded. Then
also require that no marker review stands in `CHANGES_REQUESTED`. The second
form is the one that holds after a rebase that changes no hunk: that head is
not reviewed again, so the standing review names the earlier head. It rests on
the run's own outputs, which are only as trustworthy as the workflow that
produced them (see "What you may trust from its outputs").

### Your own prompt

The built-in prompt is generic and names no product. To review against your own
conventions, keep a prompt file in your repository and name it with
`prompt-file`. Take it from a ref the pull request cannot change:

```yaml
      - uses: actions/checkout@<full sha> # vX.Y.Z
        with:
          ref: ${{ github.event.pull_request.base.sha }}
          sparse-checkout: .github/review-prompt.md
          sparse-checkout-cone-mode: false
          persist-credentials: false
      - id: review
        uses: SeriousGeese/ci-tooling/actions/pr-review-read-only@<full sha> # vX.Y.Z
        with:
          mode: review
          prompt-file: .github/review-prompt.md
          # ...as above
```

Start from `engine/review-read-only-prompt.md` and replace its `Conventions:`
paragraph. Keep the rest: it is the contract the reviewer's answer is checked
against (the JSON shape, the two severities, how an anchor is cited). A prompt
checked out from the pull request's head lets a pull request write its own
reviewer's instructions.

### Inputs and outputs

| input | half | meaning |
|---|---|---|
| `mode` | both | `review`, `post` or `single`. Required, no default. |
| `pr-number` | both | The pull request. Head, base and text are read from GitHub by this number. |
| `github-token` | both | Empty uses the job's own token. |
| `openrouter-api-key` | review | The provider key. `mode: post` refuses to start if it is given one. |
| `openrouter-model`, `openrouter-fallback-model` | review | The paid model, the only one that may issue a verdict, and the fallback, whose answer is never posted. |
| `llm-max-time` | review | Seconds for one model request. The engine default of 180 is short for a large pull request. |
| `prompt-file` | review | Your prompt, at most 120,000 bytes. Empty uses the built-in one. |
| `required` | review | Only the exact text `false` relaxes anything: see below. |
| `generated-paths` | review | Exact paths of generated files (lockfiles, snapshots), one a line, reviewed by their diff only. |
| `reviewer-logins` | both | Set it, in both halves, when the token is not the workflow's own: the logins whose reviews are this reviewer's. Use a login of its own (an app) where another workflow also posts reviews with the workflow token. |
| `result` or `result-file` | post | The review half's result. Exactly one of them. |

| output | from | meaning |
|---|---|---|
| `result` | review | The result document, one line of JSON. Empty if the review failed. |
| `result-file` | review | A file on the review job's runner holding the same document. |
| `verdict` | review | `approved`, `changes-requested`, `skipped`, `no-verdict-not-required`, `no-verdict` or `error`: what the reviewer concluded. |
| `provider` | review | `answered`, `refused` (an outage) or empty. |
| `provider-class` | review | With `refused`: `refused` (402), `quota` (429), `provider-error` (5xx), `timeout` or `malformed`. |
| `outcome` | post | `clean`, `findings` or `unreviewed` when a review was posted; `skipped` when nothing was. |
| `skipped`, `review-id` | post | Whether nothing was posted, and the id of the review that stands for this head: the one posted, or the one that was already there. |

**When the provider is down.** By default an outage fails the `review` job. With
`required: 'false'` an outage (out of credits, rate limited, a 5xx, a timeout,
an answer that is not a review) ends the job green with a warning and
`verdict: no-verdict-not-required`; the post job then posts nothing. A
misconfiguration (no key, a rejected key, a model that does not exist) and any
failure that is not the provider's are red either way. If your gate requires
the review on some pull requests and not others, compute `required` from the
same source the gate reads, and make the gate refuse `no-verdict-not-required`
wherever it requires the review.

**What makes a REQUEST_CHANGES block.** GitHub does not block a merge on a
review from the workflow's own token unless your rules say so. This action
posts the review; it does not ship the check that fails while one stands. Your
gate has to read the pull request's reviews and fail while a review that
starts with the marker line (`<!-- seriousgeese-pr-review:v2 ...`), from the
reviewer's login, is in the state `CHANGES_REQUESTED`. The marker counts only
as the exact first line of the body; the action itself ignores one quoted
anywhere else, and so should the gate. That is half of a gate: the other half,
evidence that the current head was reviewed at all, is under "Trust model".

**Which reviews it dismisses.** Only its own: a review from one of the
reviewer's logins, whose first line is the marker, in the state
`CHANGES_REQUESTED`, recorded against a commit that is not the current head.
A block on the current head is never dismissed by the action. It goes when a
later head is reviewed, or when a maintainer dismisses it. One case follows
from that: retargeting a pull request to another base without pushing leaves
an earlier block on the same head standing beside the new review, for a
maintainer to dismiss.

### What crosses between the jobs

One document: the `result` output. It names the repository, the pull request,
and the head and base commits that were reviewed, and holds the reviewer's summary and
findings as data. It holds no rendered text, no review event and no token. When
there is nothing to post it holds the reason instead, with the same head and
base.

The post half does not trust its shape. Before it sends anything it checks every
field against the same bounds the review half applies and refuses unknown
fields. It derives what can be derived: whether a finding blocks comes from its
severity, the review event from the findings, and the review body is rendered
there, with every piece of reviewer text escaped so it cannot mention, link or
forge the marker or open a block that swallows the rest of the review. Then it
reads the pull request and posts nothing if the head or the base has moved, if
it is a draft or closed, or if the newest review already read the same hunks,
so running the post job twice posts once.

A job output larger than about 100 KB cannot be handed to the next job safely,
so a result that large leaves `result` empty, with a warning, and the post job
fails. That takes dozens of long findings. For a larger result, pass the file
instead: upload `steps.review.outputs.result-file` as an artifact, download it
in the post job, and give its path as `result-file`. A file may hold up to
4,000,000 bytes, which is more than a review with the most findings allowed
can need; the post job refuses a larger one. GitHub also withholds a job
output that contains a secret's value; the post job fails on that too. It never
reads "no result" as "nothing to post".

### Moving from a driver of your own

If your repository ran this review from a script of its own, four things
differ.

- **`verdict` is decided before anything is posted.** It is an output of the
  review half, so it says what the reviewer concluded, not what is on the pull
  request. A paid answer gives `approved` even if the post job then skips (the
  head moved) or fails. What a gate has to require is in "Trust model" above,
  under "What a gate must check".
- **An empty `verdict` is not a pass.** The review step always writes one of
  the six values in the table above. A gate that used to accept an empty value
  from an older driver must stop: empty now means the step did not finish.
- **The built-in prompt is generic.** It keeps the output contract, the
  blocking classes and a short list of current GitHub Actions platform facts.
  It says nothing about your product, and nothing about review receipts or
  other machinery of your own pipeline. Rules of that kind belong in your
  `prompt-file`.
- **The engine cannot be redirected.** The action runs the engine files of its
  own revision. `REVIEW_ENGINE` and `REVIEW_BASH` in the job's environment
  select nothing; remove them when you adopt.

### What it never does

- **It never checks out or runs the pull request's code.** The review half
  fetches git objects into a scratch clone with no working tree and reads them
  as data, with hooks, filters, external diff drivers and submodules off. It
  runs no script, build or package install of the repository.
- **The step that calls the model needs no write token.** Its GitHub client
  refuses any request but a GET before a byte is sent, and its git commands only
  fetch and read. Give the job `pull-requests: read`.
- **Secrets arrive through `env:`.** No input is interpolated into script text.
  `git` and the file scan are not handed the provider key; only the model call
  is. No child process is handed the GitHub token: `git` gets a header scoped
  to github.com, and the model call gets nothing. The post step is never bound
  the key.
- **A pull request cannot widen its own review.** Which binary file types count
  as tracked assets is read from the base commit's `.gitattributes`, and the
  generated paths come from your workflow's `generated-paths`.

### What you may trust from its outputs

The driver, its rules and the built-in prompt run from the pinned revision of
this repository, so a pull request cannot rewrite them. That is narrower than
"the outputs are trustworthy", because on a `pull_request` event **the workflow
file itself comes from the pull request**. A pull request that edits your
workflow can replace the `uses:` line, change an input, or write the job's
outputs by hand.

So:

- **Trust** `verdict`, `provider` and `provider-class` from a run whose head
  commit changes nothing under `.github/` (workflows and local actions), and
  nothing else the review job reads from a checkout, such as your prompt file
  if you take it from the head against the advice above. For such a run they
  are what the pinned driver decided. If the review job checks nothing out and
  uses only pinned actions, `.github/` is the whole list.
- **Do not trust** them from a run whose head changes those paths. Judge the
  commit, not the pull request: compare the event's head commit with your
  default branch, in a job that runs your default branch's copy of the rule and
  holds no provider key. A job that acts on these outputs outside the pull
  request (opening or closing an alert, counting failures across runs) needs
  that check first; one that only fails the same pull request does not.
- **Count only real outages.** `provider-class` `malformed` and `timeout` can be
  provoked by the content of a diff, so an alert that counts refusals should
  count `refused`, `quota` and `provider-error` only.
- **Never trust the text.** The summary and findings in `result` are model
  output about the pull request's content. The post half treats them as data;
  do the same if you read the document yourself.
- **The post job trusts the review job's decision, not its shape.** A review job
  that was subverted could have a clean result posted, which would dismiss this
  reviewer's standing REQUEST_CHANGES. It could not approve, push, post on
  another pull request, or post for a head that is no longer the head.

## Verifying an adoption

```bash
# in this repo, before you cut a ref:
npm test && npm run lint && npm run shellcheck

# in the consumer:
bash .cicd/quality-gates.sh run   # must exit 0 green, 1 with the tool's own output
gh pr view <n> --json comments    # the two comments should agree
```

If the hook fails on a tree you did not expect to fail, check your install first —
it only runs `install` when `node_modules` is absent, so a stale local tree gets
reviewed as-is. That is what the `install` verb is for.

### On a Windows dev box, the gate is `test:win`

`npm test` is **red on Windows and green on CI**, on `main`, before you change
anything. Four `tests/engine/**` suites assert on Linux-host behaviour — a
symlink that needs a privilege Windows does not grant by default, a POSIX
absolute path, and two bash-engine self-checks whose inline `jq`/`gh` stubs
print differently under MSYS. Nine cases fail for those reasons and nothing else.

That standing red is worse than it sounds: it means a Windows contributor cannot
tell a regression they caused from the baseline without first running the whole
suite on `main` and diffing two failure lists by hand.

So run this instead:

```bash
# on Windows, before you open a PR:
npm run test:win && npm run lint
```

`test:win` runs everything `npm test` runs minus those four suites. It is
a **contributor convenience, not the project gate**: CI is Linux and stays on
`npm test`, which keeps running all 30 files. Nothing is skipped on the host
that actually votes on a merge.

The excluded list lives in `vitest.win.config.ts` with a host reason beside each
entry. It may only shrink — when a suite is made host-agnostic, delete its line.
`tests/contract/windows-gate.test.ts` fails if an entry names a file that no
longer exists, so the list cannot quietly outlive the problem.

`shellcheck` is not in the Windows gate because it is a separate binary that is
often absent there; CI runs it on every PR regardless.
