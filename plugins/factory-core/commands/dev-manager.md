---
description: One tick of the autonomous development manager's dispatch stage. Selects groomed (ready-for-agent) issues in priority order and dispatches autopilots to drive each to an open PR. Open PRs are then carried by /pr-unblock, /pr-review and /pr-ship. Designed for `/loop /dev-manager`.
argument-hint: [--epic <n>] [--issues <n,n,n>] [--title <regex> [--no-agent-ready]] [--dry-run]
model: sonnet
---

## User Input

```text
$ARGUMENTS
```

## Purpose

One **idempotent tick**: collect → dispatch → report → schedule.

This command is the **dispatch stage** of a four-command pipeline. Its job ends when an issue
has an open PR carrying the `dev-manager` label; from there the PR is someone else's tick:

| Stage | Command | Picks up |
|---|---|---|
| Implement | `/dev-manager` | `ready-for-agent` issues → autopilot → PR |
| Unblock | `/pr-unblock` | conflicts, review feedback, red CI, draft findings |
| Review | `/pr-review` | green CI + unreviewed head SHA → sha-bound verdict |
| Ship | `/pr-ship` | verdict ok + green + clean → squash-merge, issue → QA |

Each stage loops independently (`/loop /pr-…`), scopes independently (`--pr` / `--issues`), and
derives everything from GitHub on every tick — run only the stages you need.

State is never persisted. Every tick re-derives everything from GitHub and the filesystem, so
the manager survives restarts, crashes, and machine sleep. Running `/dev-manager` cold resumes
correctly. A scoped run stops once every scoped issue is closed, merged, or **delivered as an
open PR** — shepherding the PR from there is the pipeline's job, not this loop's.

Run it as `/loop /dev-manager` with **no interval** — it paces itself.

**Run the loop session on Sonnet.** A tick is bookkeeping: fetch state, compare it to a
handful of rules, dispatch, print. The judgment it does exercise — gate answers, escalation
wording — is short-form and well-specified by this document. The design work
happens inside the autopilot runs it launches, and those route their own phases per
`models: 'opus-sonnet'` regardless of what the manager session runs on. Paying the top model
to re-read this file every tick buys nothing.

If `$ARGUMENTS` contains `--dry-run`, the tick performs **no mutations at all** — read-only
inspection still runs so the report is real, but every write (label creation, `git merge`,
`git worktree remove`/`prune`/`add`, launching **Workflow** runs, committing, pushing,
labelling, writing a `.dev-manager-stalled` marker, asking escalation questions, and scheduling
the next wakeup) is skipped. The collector enforces its half; you enforce yours in steps 2, 3
and 4. A dry run is a one-shot preview, not a loop tick.

## 0. Repo configuration

The collector reads `.factory/config.json` itself (`node "${CLAUDE_PLUGIN_ROOT}/lib/config.mjs"`
prints the merged result): base branch, label names, priority tiers, and `dispatch` — which
Workflow each issue runs on, chosen by its labels. If `.factory/dev-manager.md` exists in the repo,
read it now: it is this repo's addendum and wins where it conflicts with the generic text below.

**GitHub calls:** use `gh api` REST (`repos/{owner}/{repo}/...`). `gh pr`/`gh issue`/`gh repo` and
`gh api graphql` are refused in some environments (cloud sessions); where a step names GraphQL, the
REST fallback beside it is the one to use there.

## 1. Collect

Run the collector. It is the tick's only assessment step:

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/dev-manager-tick.mjs" '$ARGUMENTS'
```

Keep the single quotes: a `--title` regex holds `(`, `|`, `?` that bash would interpret. If
`$ARGUMENTS` contains a `'`, write it as `'\''`.

It performs preflight (auth, labels, base-branch freshness, worktree hygiene, disk floor) and assess
(issues, PRs, scope resolution, the branch union, in-flight derivation, the per-candidate `head:`
guard, stall detection) in Node, and prints **one** decisions object:

| Field | Meaning |
|---|---|
| `ok`, `error` | `false` aborts the tick — print `error`, mutate nothing, schedule nothing |
| `dispatch` | `[{issue, title, route, workflow, args}]` — launch each with **Workflow** (step 2) |
| `stalled` | lanes the watchdog freed; the marker is already written |
| `report` | the one-screen report, with placeholders for what only you can fill |
| `wake` | `{stop: true}`, `{delaySeconds: N}`, or `null` under `--dry-run` |

Everything the old prose warned about — branch-name normalization, the `echo '<json>'` quoting
trap, three-valued `mergeable`, which CLI fields belong at which call site — is enforced in code
and covered by `${CLAUDE_PLUGIN_ROOT}/lib/dev-manager-tick.test.mjs`. Do not re-derive any of it by hand, and do not
run the `gh`/`git` commands the collector already ran.

**Under `--dry-run`** the collector still performs every read, so the report is real, and skips
every write. Pass `$ARGUMENTS` straight through; it parses `--dry-run`, `--epic`, `--issues` and
`--title` itself and aborts on an unrecognized token.

`--title <regex>` narrows candidates to issues whose title matches, case-insensitively
(`--title e2e`, `--title '(?:test|fix|e2e)'`). It is a filter, not a scope, and it always
requires the ready label (`labels.ready`) — even under `--epic`/`--issues`, which otherwise bypass that label.
`--no-agent-ready` drops the label requirement (any open issue with a matching title); it is
only valid with `--title`. An invalid regex, or a scope with no qualifying titles, aborts the tick.

With `--title`, the `--dry-run` report also lists every matching issue, `*` marking the eligible
ones (`/dev-manager --dry-run --title e2e`).

The constants it applies, for reference — all enforced in the collector, none to be re-applied
by hand:

- Concurrency cap: **2** issues in flight, counted globally across every lane on the machine.
- Disk floor: **20 GB** free on the repo's volume.
- Stall threshold: **90 minutes** with no source change under a lane's worktree.
- Wake: **1200s** when work is pending, **3600s** when idle. The wake is a fallback heartbeat;
  Workflow-completion notifications drive the responsive path.

## 2. Dispatch

For each entry in `dispatch`, invoke the **Workflow** tool **yourself, from this tick**:

```
Workflow({ name: '<workflow>', args: <args> })
```

Pass `workflow` and `args` through **verbatim** (`args.config` is the repo config the engine
needs; never drop it). `route` is a label for the report — it names the launcher command, which is
not a registered workflow, so using it as `name` fails to resolve. `workflow` and `args.mode` come
from `dispatch` in the config: the default is `factory-core:issue-autopilot` in `greenfield` mode,
and a repo can route labelled issues to its own workflow with `dispatch.routes`.

Capture each `runId`. Workflow returns immediately, so launching two in one tick still gives two
concurrent lanes.

**This is never a subagent.** The engines run on the Workflow tool, which the main loop has and
dispatched subagents do not — a subagent asked to run `/start-issue <n>` fails at launch having
created nothing. If dispatch is ever moved into a subagent it will silently stop dispatching.

If the named launch fails (a CRLF engine script blocks name resolution), use the path form — same
`args`: `${CLAUDE_PLUGIN_ROOT}/workflows/issue-autopilot.js` for `factory-core:issue-autopilot`, or
`.claude/workflows/<workflow>.js` for a repo workflow.

**Under `--dry-run`:** do not call **Workflow**. The report already names what would have launched.

### Handling each engine return

A launched run does not finish within this tick — the harness notifies when it does.

- **`completed`**: the engine already assigned the issue (Bootstrap) and labelled the PR
  with the pipeline label (Wrap-up); the result reports `assignee` and `labelled`. Nothing to write here. If
  `labelled` is false, say so in the report — the PR body carries `<!-- issue-autopilot -->`, so the
  next `/pr-unblock`, `/pr-review` or `/pr-ship` tick adopts it. A `completed` run with `prIsDraft`
  true opened a draft carrying unresolved findings; `/pr-unblock` picks it up under its
  `draft-findings` criterion.
  Then compare the PR's files against the issue's stated scope (`gh api "repos/{owner}/{repo}/pulls/<n>/files?per_page=100" --jq '.[].filename'`) and
  flag anything the issue did not ask for. Do not revert it.
- **`needs-input`**: **record** each question (issue, gate, id, question,
  options) as a pending escalation and continue. Answer it yourself from repo context and resume
  the same run — escalate to the user only when the answer would change an external contract, a
  database schema, or the issue's scope. A `gate: "mode"` question (asked by repo
  workflows that classify routes) is **always** escalated: the classifier already failed to settle it.
  ```
  Workflow({ name: '<workflow>', args: { ...<args>, clarifyAnswers: [{id, question, answer}] }, resumeFromRunId: '<runId>' })
  ```
  Keep every answer under ~40 words; long payloads exhaust the StructuredOutput retry cap.
  `clarifications`, `clarifyAnswers` and `analyzeAnswers` are aliases — the engine merges all
  three into one pool, so the key cannot be gotten wrong. Repeat every launch arg on the resume.
  **Never call AskUserQuestion here** — see step 4.
- **`failed`**: report `phase` and `context`. Do not retry the same issue this tick. The worktree
  stays for inspection and its branch keeps the issue out of the candidate list.

## 3. Report and schedule

Print the collector's `report`, filling its placeholder lines from what happened above:
`Dispatched:` outcomes, `PRs opened:`, and `Escalations:`.

Then schedule with **ScheduleWakeup** exactly as `wake` says: `{stop: true}` → `ScheduleWakeup({
stop: true })` and print a completion report; `{delaySeconds: N}` → schedule N. **`null` means
schedule nothing** — that is the `--dry-run` case, a one-shot preview rather than a loop tick.

The wake is a **fallback heartbeat, not the primary signal**. A completed Workflow run re-invokes
this loop through a harness notification, which is what makes the manager responsive; the interval
only keeps the loop alive if a run hangs or dies without notifying. Do not lower it to "be
responsive".

## 4. Escalations (last, after the wake is scheduled)

Only now, with step 3 complete, surface the recorded escalations with **AskUserQuestion** — one
call carrying all pending questions. The ordering is load-bearing: `AskUserQuestion` blocks until
a human answers, and under `/loop` there may be no human for hours. Asking before the wake is
scheduled would mean the next tick is never scheduled and the manager stops permanently, halting
the whole backlog over a single escalation. Answers are used by the **next** tick.

**Under `--dry-run`:** do not call **AskUserQuestion**. Report the questions it would have asked.

## Important

- Never merge pull requests — `/pr-ship --live` is the pipeline's only merge path.
- Never touch open PRs at all: no conflict resolution, no review-feedback fixes, no CI repair.
  That is `/pr-unblock` and `/pr-review`. PRs without the pipeline label are outside the
  pipeline entirely.
- Never label, close, or edit issues. That is `/groom-backlog`. The manager **reads** `assignees`
  to skip claimed work. Assignment happens inside the engine at Bootstrap, after selection, so a
  dispatched issue is then claimed exactly like one launched with `/start-issue`.
- Never dispatch an assigned issue, whatever its priority. A p0 with an assignee is someone
  else's work in progress, not the front of the queue.
- Never `git push --force`, `git reset --hard`, or commit to the base branch.
- Never remove a `locked` worktree, and never remove one carrying `.dev-manager-stalled`.
- Never call **AskUserQuestion** before the wake is scheduled.
- Never delegate an autopilot run to a subagent (step 2).
- Never fall through to an unscoped run when scope parsing errors or epic discovery comes back
  empty. The collector returns `ok: false` for both; honour it.
- A scope flag bypasses the ready label and nothing else (unless `--title` is also given). Assignee exclusion and the
  concurrency cap stay in force — the cap is counted **globally** across every lane on the
  machine, scoped or not, because it is a machine resource limit (concurrent worktrees exhaust
  disk).
- **Known limitation:** PR head branches not beginning with digits (`copilot/...`) yield no issue
  number, so they cannot exclude a candidate in the bulk filter. The collector's per-candidate
  `head:` guard is the mitigation.
