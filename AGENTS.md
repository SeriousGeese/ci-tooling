# ci-tooling: agent guide

**This repository is public.** Pushed branches, commit messages, pull request text and CI logs are
all readable by anyone.

- Put new code in the private `agent-tooling` repository unless a public repository has to run it.
- Never write internal details here: people, machines, private repositories, tracker IDs, internal
  URLs, or how our private systems work.
- Agent commits carry no session trailer: leave out `Claude-Session:` and any other link to an AI
  work session, even when your harness adds one by default. Co-author trailers are fine.
- Before you push, run `node scripts/check-public-surface.mjs --range origin/main..HEAD`. Keep the
  pre-push hook on (`pnpm install` enables it).
- If the check fails, read [docs/PUBLIC-SURFACE.md](docs/PUBLIC-SURFACE.md). Fix it first;
  acknowledge a line with `public-ok: <reason>` only if it is plainly safe, and list each one in
  the pull request description.
- **Never bypass.** No `gh pr merge --admin`, no merging through the API past an unmet requirement,
  no `git push --no-verify`, no turning off the hook, no changing rulesets or visibility. If you
  are blocked, stop and ask a person.
- A non-draft pull request merges by itself once checks pass. Nobody reviews it, so do not open one
  you have not finished.
- Consumers pin commits by SHA. Do not rewrite `main`.

Verify with `pnpm test`, `pnpm lint` and `pnpm shellcheck`.

## Issue tracking

Maintainers track this repository's work with [beads](https://github.com/steveyegge/beads)
(`bd`). Issues are named `cit-<hash>`. The issue database is a private DoltHub database; it syncs
with `bd dolt pull` and `bd dolt push`, never with git. Outside contributors cannot reach it, so
they file GitHub issues instead.

Only `.beads/config.yaml`, `.beads/metadata.json` and `.beads/.gitignore` are tracked. Never
commit issue data or export it into the working tree: no `issues.jsonl`, and keep `export.auto`
off. `bd config set` and `bd dolt remote` may rewrite `.beads/config.yaml` and commit it to the
current branch, so check `git status` and `git log` after running them.

One-time setup on each machine:

1. Install `dolt` and `bd`.
2. `dolt login`, with an account that has access to the issue database.
3. `bd bootstrap --yes` in the repository root. It clones the database named by `sync.remote`.
4. `git config beads.role maintainer`.

Workflow:

1. `bd dolt pull`.
2. `bd ready` to find work, `bd show <id>` to read it.
3. `bd update <id> --claim`.
4. `bd note <id> "..."` as you go.
5. `bd close <id> --reason "..."` with the evidence: the pull request, and the checks that passed.
6. `bd dolt push`.

Programs that span several repositories, decisions that bind several of them, and cross-repository
milestones are tracked in the organization's own issue database, not here. A change to this
repository's code is still an issue in this repository's database, linked to the organization
issue that tracks it. Maintainers find the rules for what goes where, and how to reach and link
that database, in the shared doc `org-beads.md` in the private `agent-tooling` repository
(docs/agents/shared/).
