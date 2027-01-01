# factory-core

An autonomous issue-to-merge pipeline for GitHub repositories, as a Claude Code plugin. Groomed
issues become PRs without a human in the loop until the final approval.

| Stage | Command | Picks up |
|---|---|---|
| Groom | `/groom-backlog` | recent issues → `ready-for-agent`, or one clarifying comment |
| Implement | `/dev-manager` | `ready-for-agent` issues → one autopilot per issue → PR |
| Autopilot | `/start-issue <n>` | one issue: spec → plan → test-first implement → review loop → PR |
| Unblock | `/pr-unblock` | conflicts, review threads, red CI, draft findings |
| Review | `/pr-review` | green CI + unreviewed head SHA → SHA-bound verdict, full suite on the merge |
| Ship | `/pr-ship [--live]` | verdict ok + green + human approval → squash-merge, issue → QA |
| Board | `board-trueup` skill | Projects v2 status matches PR state |

Every stage is one idempotent **tick** that re-derives its state from GitHub, so loops survive
restarts. Run each as `/loop /<stage>` with no interval; ticks pace themselves.

## Design

- **Decisions in code, actions in the model.** Each tick's assessment is a tested Node collector
  (`lib/`); the model acts only on the object it emits.
- **GitHub is the state store.** The pipeline owns only PRs carrying its label. A review verdict is
  a marker comment bound to the head SHA, so any push invalidates it with nothing to clean up.
- **One gate per run.** The autopilot asks questions once, batched, at planning; everything else it
  answers itself and lists in the PR body for review.
- **The human approval is the last gate.** `/pr-ship` merges only PRs a person approved, and runs in
  shadow mode until `--live`.

## Requirements

- `gh` (authenticated) and `git`; Node 20+; Python 3 for `board-trueup`. Everything but the Projects v2 board
  moves uses `gh api` REST, so it works where GraphQL is blocked (e.g. Claude Code cloud sessions).
- The **Workflow** tool, for the autopilot engine (not on every plan; see `/config`).

## Configure

Optional `.factory/config.json` at the repo root, deep-merged over the defaults in `lib/config.mjs`.
Print the effective config with `node <plugin>/lib/config.mjs`.

```json
{
  "defaultBranch": "main",
  "labels": { "ready": "ready-for-agent", "pipeline": "dev-manager" },
  "board": { "owner": "my-org", "ownerType": "organization", "number": 3 },
  "commands": {
    "build": "npm run build",
    "test": "npm test -- --run",
    "fullTest": "npm run test:all",
    "format": "npm run format"
  },
  "review": { "rubric": "docs/review-rubric.md", "checks": [] },
  "planner": "builtin"
}
```

| Key | Default | Purpose |
|---|---|---|
| `defaultBranch` | origin/HEAD, else `main` | base for worktrees, diffs and merges |
| `branchIssuePad` | `0` | zero-pad width in `<issue>-<slug>` branch names |
| `labels.*` | see `lib/config.mjs` | ready, pipeline, verdict, risk, hotfix and priority labels |
| `board.*` | no board | Projects v2 board for QA moves and `board-trueup` |
| `commands.*` | inferred from CLAUDE.md | build, test, full test, format, lint, start app |
| `planner` | `builtin` | `builtin` writes spec/plan/tasks itself; `speckit` uses `/speckit.*` |
| `review.rubric`, `review.checks` | none | autopilot review rubric file; shell checks that must exit 0 |
| `bootstrap.steps` | none | extra setup the autopilot runs in each new worktree |
| `dispatch.*` | core engine, greenfield | which Workflow `/dev-manager` launches; `routes` sends labelled issues to a repo workflow |

### Per-command addenda

A file at `.factory/<command>.md` (for example `.factory/pr-review.md`) is read by that command and
wins over its generic text. Put repo-specific rules there — test-suite quirks, deploy facts, known
false alarms — instead of forking the plugin.

## Install

```
/plugin marketplace add stonelasley/skills
/plugin install factory-core@st1-skills
```

Cloud sessions (claude.ai/code) do not load marketplaces a repo declares in its settings, and the
Workflow tool loads scripts only from inside the working directory. Put the plugin inside the repo,
one of three ways:

- **Setup-script clone (no committed copy):** in the cloud environment's setup script,
  `git clone --depth 1 https://github.com/stonelasley/skills <repo>/.factory/vendor/skills`, and
  gitignore `.factory/vendor/`. The plugin root is then `.factory/vendor/skills/plugins/factory-core`.
- **Submodule:** pinned to a skills commit; make sure the checkout initialises it.
- **Committed copy:** simplest, but every fix must be copied in by hand.

Then follow `<plugin root>/commands/<name>.md` with that root in place of `${CLAUDE_PLUGIN_ROOT}`,
directly or through thin `.claude/commands/` shims.

## GitHub access

The tick scripts use `gh api` REST (`lib/gh-rest.mjs`), because `gh pr|issue|repo` and GraphQL are refused
in cloud sessions. Two batched lookups try GraphQL first for speed and fall back to REST. Review-thread
resolution falls back to the cloud-only `pulls/<n>/ccr/review_threads` route; where neither works,
`/pr-ship` blocks with `review-thread state unknown` rather than merge blind. Board moves (Projects v2) have no REST API: they need GraphQL and are
skipped without it, as is `board-trueup`.

## Test

```
node --test lib/*.test.mjs
```
