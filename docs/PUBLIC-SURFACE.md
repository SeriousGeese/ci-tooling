# What may be public, and how to get past the check

Everything here is public the moment a branch is pushed: files, commit messages, pull request
text and CI logs. Internal tooling belongs in the organization's private `agent-tooling`
repository. **Code goes there unless a public repository has to run it.**

## What the check does

`scripts/check-public-surface.mjs` runs as the required `public-surface` CI job and in the
pre-push hook (`pnpm install` enables it). It fails on:

| Finding | Rule |
|---|---|
| A path nobody listed | every tracked file must match `paths` in `public-surface.json` |
| Internal-looking text | email addresses, personal home paths, private addresses and hosts, tracker IDs, repositories not listed as public, private names |

It reads tracked files, every commit of the pull request (message and added lines, even if a
later commit removes them), and the pull request's title and description (except Dependabot's,
which quote other projects). It reports locations
and never prints the matched text, because the log is public.

It is a tripwire for mistakes, not a secrecy boundary: it cannot recognize a confidential idea,
and the CI job runs after the branch is already visible. Secret push protection covers supported
credential formats.

## 1. Fix it (first choice)

Move the content to `agent-tooling`, or reword it. If a commit you have **not pushed** contains
the problem, amend it.

Already pushed? Treat it as public. Rotate a credential first. Then tell an owner. Deleting the
branch or force-pushing does not make it private again.

## 2. Acknowledge it (the text is meant to be public)

**A line:** put `public-ok: <reason>` on that same line, in a comment. The reason needs at least
ten characters. The same works on a line of a commit message or pull request description.

```sh
RANGE=10.0.0.0/8  # public-ok: documentation example of a private range
```

**A new path:** add it to `paths` in `public-surface.json`. Entries match one directory level at
a time. A code owner must approve, because this is where the public surface grows.

**A new public repository:** add it to `publicRepositories`, also with approval.

**Agents may** acknowledge a line that is plainly safe, such as an example value or a name that
is already public, and must list every `public-ok` they add in the pull request description.
**Agents must ask a person first** before adding a path or repository, removing a private name,
weakening a rule, or acknowledging anything they are unsure about.

## 3. Bypass it (the check or the approval is in the way)

Organization owners can bypass the branch rules. **This is a person's decision.**

1. On the pull request, comment what is being bypassed and why.
2. Turn off auto-merge if it is on. GitHub hides the next option while it is.
3. Select **Merge without waiting for requirements to be met**, and confirm.
4. If the check was wrong, open a follow-up to fix it.

GitHub records each bypass under the repository's **Settings → Rules → Rule insights**.

To skip only the local hook, a person can run `git push --no-verify`. CI still runs.

**Agents must not** bypass, even when their login could: no `gh pr merge --admin`, no merge
through the API while a requirement is unmet, no `git push --no-verify`, no disabling the hook
(`core.hooksPath`), and no editing of rulesets, required checks or this repository's visibility.
Agents use a person's login, so GitHub cannot tell them apart. This rule is what does. An agent
that is blocked stops, says which requirement is in the way, and asks.

`.claude/settings.json` denies the obvious commands. It is a reminder, not the rule.

## Who approves

`.github/CODEOWNERS` covers the check and its configuration, the workflows, this page and the
agent instructions. A change there needs an owner other than its author. Other pull requests need
no approval, only passing checks.

## Maintaining the private names

`privateNameHashes` holds salted hashes, so the list is not readable here. That is obfuscation: a
short name can be guessed. To add one, run this and paste the result:

```sh
node scripts/check-public-surface.mjs --hash <name>
```
