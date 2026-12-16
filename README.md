# ci-tooling

Shared GitHub Actions and the pull request review engine used by SeriousGeese repositories.

| Path | What it is |
|---|---|
| `actions/resolve-gh` | finds a working `gh` on the runner |
| `actions/pr-review` | runs the review engine on a pull request |
| `actions/pr-review-read-only` | reviews a pull request and posts a native review; it cannot patch, push or merge |
| `actions/ci-gate` | one required check that summarizes a workflow's jobs |
| `actions/engine` | tells a workflow where the engine directory is, for a caller that runs engine files itself |
| `engine/` | the engine the actions run |

Adopting it: [docs/CONSUMER-GUIDE.md](docs/CONSUMER-GUIDE.md). Pin a full commit SHA.

**This repository is public.** What belongs here, and how to acknowledge or bypass the check that
enforces it: [docs/PUBLIC-SURFACE.md](docs/PUBLIC-SURFACE.md).
