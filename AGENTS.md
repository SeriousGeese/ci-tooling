# ci-tooling: agent guide

**This repository is public.** Pushed branches, commit messages, pull request text and CI logs are
all readable by anyone.

- Put new code in the private `agent-tooling` repository unless a public repository has to run it.
- Never write internal details here: people, machines, private repositories, tracker IDs, internal
  URLs, or how our private systems work.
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
