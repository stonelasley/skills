---
description: One tick of the PR ship stage. Finds pipeline PRs that passed pipeline review with green CI and clean mergeability, squash-merges one per tick, and moves the delivered issue to QA on the project board. SHADOW by default — pass --live to actually merge. Designed for `/loop /pr-ship`.
argument-hint: [--live] [--pr <n,n>] [--dry-run]
model: sonnet
---

## User Input

```text
$ARGUMENTS
```

## Purpose

One **idempotent tick** of the pipeline's ship stage: collect → merge (at most one) → report →
schedule. This is the only place in the whole pipeline allowed to merge, and in many repos merging
**is deploying** (a push to the base branch triggers a release). That is why:

- **Shadow is the default.** Without `--live` the tick reports exactly what it would merge and
  the QA move it would make, and writes nothing. Run it in shadow until the gate has earned
  trust, then flip the loop to `/loop /pr-ship --live`.
- **One PR per tick, oldest first.** Each squash-merge can turn the remaining PRs CONFLICTING;
  `/pr-unblock` absorbs the cascade one merge at a time.
- Every gate is mechanical, so in `--live` mode the merge, the board move, and the lane cleanup
  all happen **inside the collector script**, not by hand. The model reports and escalates.

Run as `/loop /pr-ship`, no interval. **Run the loop session on Sonnet** — a ship tick is pure
bookkeeping.

## 0. Repo configuration

`node "${CLAUDE_PLUGIN_ROOT}/lib/config.mjs"` prints the repo's config: `defaultBranch`, `labels.*`,
and `board.*` (the Projects v2 board and its QA status; `board.number: null` disables the move). If
`.factory/pr-ship.md` exists in the repo, read it: it is this repo's addendum.

**GitHub calls:** use `gh api` REST (`repos/{owner}/{repo}/...`). `gh pr`/`gh issue`/`gh repo` and
`gh api graphql` are refused in some environments (cloud sessions); where a step names GraphQL, the
REST fallback beside it is the one to use there.

## 1. Collect (and, under `--live`, act)

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/pr-pipeline-tick.mjs" ship $ARGUMENTS
```

A PR is eligible only when **all** gates hold, and the collector names every blocker on the
near-misses: not draft, `mergeable=MERGEABLE`, CI fully green, no human changes-requested, **a
human approving review** (`reviewDecision=APPROVED`), zero unresolved review threads, and a
`/pr-review` marker whose `verdict=ok`, **whose SHA equals the current head** (any push since
the review disqualifies it), and which records a full-suite test run: `e2e=pass`, or
`e2e=waived` for docs-only diffs. CI may run only a subset, so the marker's `e2e` field is the
proof the full suite ran — an `ok` marker without it blocks as `e2e not verified`.

The human approval is the pipeline's deliberate final gate, not a workaround: the pipeline's
account authors these PRs and cannot self-approve, and merging may deploy. `labels.reviewedOk` on a PR means "reviewed by the
pipeline, ready for your one-click approval"; until that click, this stage reports
`awaiting human approval` and does nothing.

Under `--live` (and not `--dry-run`) the collector squash-merges the one candidate
(REST `PUT pulls/<n>/merge` with `merge_method=squash`; the remote branch auto-deletes when the repo setting is on), moves the delivered issue to the
`board.qaStatus` column of the configured board via GraphQL (skipped when `board.number` is null; reported as not moved where GraphQL is refused, since Projects v2 has no REST API), and removes the lane's
worktree and local branch (never a stalled or dirty one — those are kept and noted). The
`performed` object records exactly what happened, including failures.

`ok: false` aborts the tick: print `error`, mutate nothing, schedule nothing.

## 2. Report and schedule

Print the collector's `report` as-is — it is complete; this stage has no placeholders. Then
schedule with **ScheduleWakeup** exactly as `wake` says; `null` (dry-run) means schedule
nothing.

Escalate with **AskUserQuestion, only after the wake is scheduled**, when:

- `performed.merged` is false — a merge that passed every gate still failed (branch
  protection, a race). Include `mergeError` verbatim.
- `performed.qa.moved` is false — the merge landed but the board move did not; the issue needs
  a hand-move and the reason says why.

A blocked PR is **not** an escalation — it is another stage's work in progress, already named
on the report's `Blocked:` lines.

## Important

- **Never merge in shadow mode**, and never merge by hand (`gh pr merge` or the merge API) — the collector under
  `--live` is the only merge path, because it checks every gate atomically with the merge.
- Never touch PRs lacking the pipeline label (`labels.pipeline`).
- Never merge more than one PR per tick, and never force anything: no `--admin`, no
  `--force`, no deleting remote branches by hand.
- A `labels.reviewedOk` label alone proves nothing — the sha-bound marker is the contract; labels are
  for humans.
- Never call **AskUserQuestion** before the wake is scheduled.
