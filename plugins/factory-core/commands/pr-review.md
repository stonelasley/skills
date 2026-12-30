---
description: One tick of the PR review stage. Watches dev-manager PRs, and when one has green CI and an unreviewed head SHA, runs an adversarial code review, posts blocking findings as inline comments, and records a sha-bound verdict. Run as `/loop /pr-review` (self-pacing), or `--pr <n,n>` for one PR.
argument-hint: [--pr <n,n>] [--extra-round] [--dry-run]
---

## User Input

```text
$ARGUMENTS
```

## Purpose

One **idempotent tick** of the pipeline's review stage: collect → claim → review → post → verdict →
escalate → report. It watches the pipeline's PRs autonomously — waiting out running CI, skipping PRs
another stage owns — and reviews each head SHA **once**, critically: regressions, test gaps,
API-contract changes, performance, security.

The review loop must **converge**. The verdict turns on **blocking** findings only; everything else
is reported as a follow-up that no stage works. A re-review verifies the previous round and reviews
the delta, not the whole PR again. After `maxRounds` needs-work rounds the stage stops and asks a
human.

The verdict cannot be a GitHub approval: these PRs are authored by the same account `gh` runs
as, and GitHub refuses self-approval. Instead the verdict is a **marker comment binding the
verdict to the reviewed SHA** — `<!-- pr-review sha=<oid> verdict=<ok|needs-work> ... -->` —
plus a `labels.reviewedOk` / `labels.needsWork` label for humans. `/pr-ship` trusts the marker; any push
invalidates it automatically. Run this loop on the **session default model** — the review quality
is the whole point of the stage.

**Three run modes.** `/loop /pr-review` (no interval) is the default and self-paces from the
collector's `wake`, which already backs off on its own: 15m while something is in flight, 20m with
work to do, 1h when idle. Because the wake is scheduled when the tick *ends*, a long full-suite tick
can never overlap the next one. `/loop 60m /pr-review` pins a fixed hourly cadence instead and
cannot adapt — only use it if you want a guaranteed wall-clock rhythm, and keep the interval above
the time a full-suite run takes, or ticks overlap. `/pr-review --pr <n,n>` reviews those PRs once; the collector
returns `stop: true` and the loop ends.

## 0. Repo configuration

Run `node "${CLAUDE_PLUGIN_ROOT}/lib/config.mjs"` once and keep the JSON. Below, `<base>` is its
`defaultBranch`, label names come from `labels.*`, and `commands.*` are the repo's build, test and
format commands (when one is null, take it from the repo's CLAUDE.md or README). If
`.factory/pr-review.md` exists in the repo, read it now: it is this repo's addendum and wins where
it conflicts with the generic text below.

**GitHub calls:** use `gh api` REST (`repos/{owner}/{repo}/...`). `gh pr`/`gh issue`/`gh repo` and
`gh api graphql` are refused in some environments (cloud sessions); where a step names GraphQL, the
REST fallback beside it is the one to use there.

## 1. Collect

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/pr-pipeline-tick.mjs" review $ARGUMENTS
```

Emits one decisions object:

- `review` (up to 2): `{pr, headRefOid, why, round, maxRounds, lastReviewedSha}` — green CI, zero
  unresolved threads, no `ok` marker at head, no live claim, under the round cap.
- `escalate`: PRs with a new SHA that already have `maxRounds` needs-work rounds (3; 1 for PRs
  labelled `hotfix`).
- `waiting` (CI running, open threads, another session's live claim — no action), `skipped`
  (drafts, conflicts, red CI, human changes-requested, awaiting a human after escalation),
  `deferred`, `report`, `wake`.

`ok: false` aborts the tick. It also ensures the two labels exist. `--extra-round` (needs `--pr`)
lifts the round cap for the named PRs.

`--pr <n,n>` scopes the whole tick to those PRs. The collector reports `scope` and
`PRs owned: N in scope`, drops any that is not an open pipeline PR (label `labels.pipeline`) into `guards`, and returns
them all — the 2-per-tick cap does not apply, so `deferred` is empty. A scoped run is one-and-done:
review what it returns, report, and **schedule nothing** (see step 7). Use it to review a specific
PR on request, or to re-review one after `--extra-round`.

## 2. Claim

Before any review work on a `review` entry, claim its SHA:

```bash
gh api -X POST repos/{owner}/{repo}/issues/<n>/comments -f body="Review in progress at <headRefOid>.

<!-- pr-review-claim sha=<headRefOid> id=<8 random hex chars> -->"
```

Re-read the PR comments (`gh api "repos/{owner}/{repo}/issues/<n>/comments?per_page=100&page=N"`, paging until a short page; `--paginate` can stop after one page). Among claims
for this SHA posted in the last 2 hours with no review marker for this SHA after them, the earliest
wins. If the earliest carries a different `id`, another session owns this review: do nothing more on
this PR this tick. Later ticks see the live claim as `waiting`; an abandoned claim lapses after 2
hours.

## 3. Review

### Scope, by `why`

- **`never reviewed`:** the whole PR, `git diff origin/<base>...<headRefOid>`.
- **`new commits since last review`:** give every review subagent three inputs:
  1. **Prior findings** — every review thread with its replies and resolution (`gh api graphql`
     `reviewThreads { nodes { isResolved comments { nodes { path line body } } } }`, or where GraphQL is
     refused `gh api repos/{owner}/{repo}/pulls/<n>/ccr/review_threads` plus
     `gh api repos/{owner}/{repo}/pulls/<n>/comments`) and the
     follow-up lists in earlier marker comments.
  2. **Delta** — `git diff <lastReviewedSha> <headRefOid>`. When `<base>` was merged in between,
     restrict it to the PR's own paths (`git diff --name-only origin/<base>...<headRefOid>`) and have
     one subagent confirm the merge dropped no PR hunk.
  3. **The whole PR diff**, for context.

  The work, in order: (a) for each prior finding, whether the fix holds — checked against its failure
  scenario, at every instance, not only the quoted line — or, where the fixer pushed back, whether
  the pushback is right; (b) regressions the delta introduces. A finding on code the delta did not
  touch is posted only when it is blocking.
- **`re-review after pushback`:** the fixer resolved every thread at this SHA without changing code,
  i.e. it argued the findings were wrong. Do **not** re-run the review — a fresh pass cannot see the
  pushback and would re-find the same issues. Read the resolved threads, judge each argument on its
  merits, and either accept (verdict `ok`, no new comments) or reject it (keep `needs-work` and
  escalate in step 6).

### Fan-out

Launch **parallel review subagents**, one per dimension — (a) correctness/regressions,
(b) security/tenancy/performance, (c) API contracts/test gaps. Each brief carries the repo path, PR
number, head SHA, PR labels, the scope above, the blocking rule and the finding contract.

### Blocking rule

A finding is **blocking** when merging this SHA would, compared with `<base>`:

- produce wrong behavior or a crash on a production path;
- regress security, permissions, tenant isolation or data exposure;
- lose data, or make a write that cannot be undone;
- break a published API contract; or
- leave the PR's primary behavior unprotected — the suite stays green with that behavior broken.

Every other finding is **non-blocking**: docs, decision records, PR-body and code-comment prose; test
strength for secondary behavior; telemetry and diagnostic completeness; performance within existing
budgets; behavior identical on `<base>`; style.

### Finding contract

Each subagent returns, per finding:

- `path:line` on the RIGHT side of the diff at the head SHA;
- the defect and a concrete failure scenario (input or state → wrong result);
- evidence: the code read, and for any claim about data, configuration or runtime (id widths,
  sampling state, row counts, what production carries) the query, file or command output proving it;
- `blocking: true|false` under the rule above;
- `reverses`: the prior finding it contradicts or undoes, or `none`;
- the remedy as options with their trade-offs.

It also returns what it checked and found clean.

### Adjudicate

Keep a finding only when the evidence it cites verifies it. Merge duplicates. A finding whose
`reverses` is not `none` survives only when it is blocking, and its comment states why the earlier
request was wrong.

**Under `--dry-run`:** claim nothing, review nothing, post nothing, label nothing.

## 4. Post

- **Blocking findings** → one **COMMENT review with inline comments**
  (`gh api -X POST repos/{owner}/{repo}/pulls/<n>/reviews` with `commit_id`, `event: "COMMENT"`, and a
  `comments` array of `{path, line, body}` — line numbers must exist on the RIGHT side of the diff;
  verify each against the head-SHA file content first). Each inline comment creates a **resolvable
  review thread**, and every open thread is work `/pr-unblock` will do and `/pr-ship` will block on.
  A COMMENT-event review works on your own PRs; only approve/request-changes are refused.
- **Non-blocking findings** → one line each, `path:line — defect`, under **Follow-ups
  (non-blocking)** in the marker comment (step 5).

## 5. Verdict

After each review, before posting anything, re-read the head:
`gh api repos/{owner}/{repo}/pulls/<n> --jq .head.sha`. If it moved mid-review, post **nothing** — the next tick
re-reviews the new SHA. Otherwise:

- **Zero blocking findings** → verdict `ok`.
- **Any blocking finding** → verdict `needs-work` (`/pr-unblock` works the threads; its push
  re-triggers review on the new SHA).

**An `ok` verdict additionally requires a passing full test run on the merge of the reviewed SHA
with `origin/<base>`** — `commands.fullTest`, or `commands.test` when that is null. CI often runs a
subset; green checks alone do not prove the full suite. Before posting `ok`:

1. Check out the reviewed SHA in a worktree (`git fetch origin <branch> && git worktree add
   <worktreeDir>/<branch> <branch>`, or reuse the lane's existing worktree at that SHA), then
   `git merge origin/<base>` in it.
2. Build and run the full suite there. All tests must pass.
3. Record the result in the marker as `e2e=pass`, say the run was against the merge, and include
   the passed-test counts in the summary line.

**Test the merge, never the bare head.** The merge is what `/pr-ship` produces; a stale head is a
tree that will never exist on `<base>`, so testing it manufactures failures that vanish on merge
(measure staleness with `git rev-list --left-right --count origin/<base>...<headRefOid>`). A merge
**conflict** is itself a real finding — report it and stop.

**Waiver:** a diff whose changed files are all docs, specs or agent configuration (nothing in source
or test code) skips the run and records `e2e=waived`. Everything else runs it.

Full-suite failures on the merge are blocking findings: post them, verdict `needs-work`, no `e2e`
claim. **First confirm the PR owns them**: re-run the failing tests on `origin/<base>` alone; if they
fail there too, it is not this PR's finding and belongs in an issue.

`/pr-ship` refuses any `ok` marker that lacks `e2e=pass` or `e2e=waived` (`shipAssessment` names
the blocker `e2e not verified`), so skipping the run quietly is not possible.

Post the marker comment — one summary line, the follow-ups (omit the heading when there are none),
then the marker, with `critical=` the count of blocking security/data-loss findings and `high=` the
other blocking findings:

```bash
gh api -X POST repos/{owner}/{repo}/issues/<n>/comments -f body="Pipeline review round <round>: <verdict, one line>.

Follow-ups (non-blocking):
- <path:line — defect>

<!-- pr-review sha=<headRefOid> verdict=<ok|needs-work> critical=<c> high=<h> -->"
```

Then set the labels (REST: `gh pr edit` needs GraphQL, which can be blocked or hit Projects-classic errors;
the DELETE 404s harmlessly when the label was absent):

```bash
echo '{"labels":["<labels.reviewedOk>"]}' | gh api -X POST repos/{owner}/{repo}/issues/<n>/labels --input -
gh api -X DELETE repos/{owner}/{repo}/issues/<n>/labels/<labels.needsWork>
```

(Swap the two names for a `needs-work` verdict.)

An `ok` verdict does not merge anything: by default `/pr-ship` requires an approving review from a
human code owner, which is the pipeline's deliberate final gate. `labels.reviewedOk` is the signal
that a PR is ready for that one-click approval; `/pr-ship` reports `awaiting human approval`
until it lands.

## 6. Escalate

For each `escalate` entry, and for each rejected pushback from step 3, post once:

```bash
gh api -X POST repos/{owner}/{repo}/issues/<n>/comments -f body="Pipeline review: <rounds> needs-work rounds — stopping for a human decision.
Open blocking findings: <one line each, or none>.
Recommendation: <merge with the follow-ups | one more round | rethink the approach>, because <reason>.

<!-- pr-review-escalated sha=<headRefOid> rounds=<rounds> -->"
```

The marker makes later ticks skip this SHA until a push. Once step 7 is done — the wake scheduled,
or the report printed in a mode that schedules none — ask with **AskUserQuestion**. When the answer
is another round, run `/pr-review --pr <n> --extra-round`.

## 7. Report and schedule

Print the collector's `report`, filling each `<verdict>` placeholder. Then schedule by run mode:

- **Fixed interval** (`/loop 60m /pr-review`): schedule nothing. The harness owns the cadence, and
  a **ScheduleWakeup** here would run a second timer against the same stage.
- **Self-paced** (`/loop /pr-review`, no interval): schedule with **ScheduleWakeup** exactly as
  `wake` says — do not substitute your own number. `stageWake` already paces it: 900s while
  anything is in flight (CI running, open threads, another session's live claim), 1200s with work
  to do, 3600s when idle. `null` means schedule nothing; `{stop: true}` means end the loop.
- **Scoped** (`--pr`): the collector returns `{stop: true}`. Report and stop.

A tick that reached an `ok` verdict may have spent a long time in the full suite. Report the elapsed
reality rather than the nominal interval, so the next tick is not assumed to be due.

## Important

- Never merge pull requests — that is `/pr-ship`. Never push commits to the PR — that is
  `/pr-unblock`.
- Never touch PRs lacking the pipeline label (`labels.pipeline`).
- One marker per review, bound to the exact SHA reviewed. Never post a marker for a SHA you did
  not review, and never edit or delete old markers — the latest one wins by construction.
- Never review a SHA whose live claim is not yours.
- Never submit a GitHub review with `--approve` or `--request-changes`; the marker and labels
  are the contract.
- Never call **AskUserQuestion** before the wake is scheduled — except in the modes that schedule
  no wake at all (fixed interval, `--pr` scope), where the report itself is the gate to clear first.
