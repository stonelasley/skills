---
description: One tick of the PR unblock stage. Finds dev-manager PRs stuck on merge conflicts, review feedback, failing checks, or draft findings, and dispatches subagents to clear them. Designed for `/loop /pr-unblock`.
argument-hint: [--pr <n,n>] [--dry-run]
model: sonnet
---

## User Input

```text
$ARGUMENTS
```

## Purpose

One **idempotent tick** of the pipeline's unblock stage: collect → unblock → watch → report →
schedule. This is the babysit half of the old monolithic `/dev-manager`, split out so it can be run,
scoped (`--pr`), and paused on its own. `/dev-manager` dispatches implementations; this command
keeps the resulting PRs moving; `/pr-review` reviews them; `/pr-ship` merges them.

State is never persisted — every tick re-derives everything from GitHub. Run it as
`/loop /pr-unblock` with no interval; it paces itself. **Run the loop session on Sonnet** — the
tick is bookkeeping; the fixing happens inside the subagents it launches, on the model the collector
names.

## 0. Repo configuration

Run `node "${CLAUDE_PLUGIN_ROOT}/lib/config.mjs"` once and keep the JSON. Below, `<base>` is its
`defaultBranch`, label names come from `labels.*`, and `<build>`, `<test>`, `<format>` are
`commands.build`, `commands.test`, `commands.format` (when one is null, take it from the repo's
CLAUDE.md or README). Substitute them into the fixer brief. If `.factory/pr-unblock.md` exists in
the repo, read it now and append it to the fixer brief: it is this repo's addendum and wins where it
conflicts with the generic text below.

**GitHub calls:** use `gh api` REST (`repos/{owner}/{repo}/...`). `gh pr`/`gh issue`/`gh repo` and
`gh api graphql` are refused in some environments (cloud sessions); where a step names GraphQL, the
REST fallback beside it is the one to use there.

## 1. Collect

```bash
node "${CLAUDE_PLUGIN_ROOT}/lib/pr-pipeline-tick.mjs" unblock $ARGUMENTS
```

The collector lists only open PRs carrying the pipeline label (`labels.pipeline`), settles three-valued
mergeability, counts **unresolved review threads** (not raw comments — a resolved thread stays
addressed), classifies each PR (`conflict` > `review` > `checks` > `draft-findings`), and caps
the tick at 2 actions. It emits one decisions object: `babysit` (act on these —
`{pr, reason, worktree, headRefName, fixerModel}`), `deferred`, `unknownMergeable` (left until next
tick), `report`, `wake`. `fixerModel` is `opus` for PRs labelled `labels.risk`, `sonnet` otherwise.

`ok: false` aborts the tick: print `error`, mutate nothing, schedule nothing.

## 2. Unblock

For each entry in `babysit`, launch a background subagent with `model: '<fixerModel>'`:

> **Setup.** Work in the worktree at `<worktree>` (branch `<headRefName>`). If no worktree exists,
> create one from the PR's head branch (`git fetch origin <branch>` then
> `git worktree add <worktreeDir>/<branch> <branch>`). If creating the worktree fails, do not
> improvise a different worktree — return `blocked` with the failure as the note. Then try
> EnterWorktree with the worktree path; if it errors, use the `git -C` fallback below. Confirm
> `git branch --show-current` is `<headRefName>`; if it is not, change nothing and return `blocked`
> with `BRANCH MISMATCH: checked out <current>, PR #<pr> expects <headRefName>`.
>
> **If `reason` is `conflict`, resolve the conflict FIRST**, before anything else:
> ```bash
> git fetch origin <base> && git merge origin/<base>
> ```
> Merge, never rebase — rebasing a pushed branch needs `git push --force`, which this pipeline
> never does. Resolve each file on its merits; never blanket `--ours`/`--theirs`. Then run `<build>` and
> `<test>` before pushing. If it is not mechanically
> resolvable, `git merge --abort` and return `blocked` naming the conflicted files.
>
> **If `reason` is `checks`**, fix the cause of the failing CI check and push.
>
> **If `reason` is `draft-findings`**, work the unresolved-findings checklist in the PR body; when
> every item is fixed and tests pass, update the body (`gh api -X PATCH repos/{owner}/{repo}/pulls/<pr> -F body=@<file>`)
> and mark it ready: `gh pr ready <pr>`, or where GraphQL is refused
> `gh api -X POST repos/{owner}/{repo}/pulls/<pr>/ccr/ready_for_review`.
>
> **If `reason` is `review`**, work the unresolved review threads.
> If a `receiving-code-review` skill is installed, load it first.
> 1. Fetch the unresolved threads: `gh api graphql` with
>    `pullRequest(number:<pr>){reviewThreads(first:100){nodes{id isResolved comments(first:20){nodes{databaseId path line body}}}}}`,
>    or where GraphQL is refused `gh api repos/{owner}/{repo}/pulls/<pr>/ccr/review_threads` (unresolved =
>    `resolved: false`; bodies via `gh api repos/{owner}/{repo}/pulls/comments/<comment_id>`).
>    Read the latest `pr-review` marker comment too: its **Follow-ups (non-blocking)** list is not
>    work for this run.
> 2. For each thread, verify the finding against the code, then do one of:
>    - **Fix it at every instance** — the quoted line, its sibling call sites, and every copy of the
>      same claim in code comments, docs and the PR body (search for the pattern). **Prove the fix
>      against the reviewer's failure scenario:** a test that fails with the fix reverted or
>      mutated and passes with it in place. Restore the fix after the check.
>    - **Push back** when the finding is wrong, or is not blocking under `/pr-review`'s blocking
>      rule: prepare a reply carrying the evidence, and change no code for it.
> 3. Format the changed files with `<format>` (skip if the repo has no formatter).
> 4. Run `<build>` and `<test>`. If anything fails, stop and
>    return `failed` with the failing tests as the note.
> 5. Commit (`fix(<scope>): address PR review feedback`) and `git push`.
> 6. Reply to every thread — what changed and the proof, or the pushback and its evidence — then
>    resolve it. Reply over REST: `gh api -X POST repos/{owner}/{repo}/pulls/<pr>/comments/<first comment id>/replies -f body=...`.
>    Resolve with GraphQL `resolveReviewThread`, or where GraphQL is refused
>    `gh api -X POST repos/{owner}/{repo}/pulls/<pr>/ccr/comments/<first comment id>/resolve`. This pipeline runs unattended: a resolved thread is
>    the machine-readable signal that feedback was handled, and `/pr-review` will not re-review
>    while threads stay open.
>
> Post nothing to issues; replies on this PR's review threads are the only comments you write.
> Never force-push, rebase, or commit to `<base>`.
> Return `{"status":"addressed"|"blocked"|"failed","pr":N,"reason":"<the reason given>","note":"..."}`.
> Never end your turn to wait on a Monitor or background notification — as a subagent, nothing
> re-wakes you; the notification lands in the parent as a false "finished". Long-running work
> (long test suites, container startup) must be awaited synchronously in the foreground.
> After EnterWorktree, run git bare (`git status`). If EnterWorktree errors (it refuses from a
> repo-root session), run git as `git -C <worktree> <subcommand>`, one git command per call.
> Never `cd <worktree> && git …`: Claude Code prompts on git after a directory change regardless
> of allow rules, and an unattended prompt stalls the fixer for hours.

**Under `--dry-run`:** launch nothing, create no worktree. The report names what would run.

## 3. Watch in-flight fixers

A dispatched fixer that has gone quiet is usually alive. Before acting on one:

1. Read the last entry of its transcript (`~/.claude/projects/<project>/<session>/subagents/agent-<id>.jsonl`).
   A trailing `tool_use` with no `tool_result` is a pending call; when it is a permission-gated
   command (`git commit`, `git push`, `git branch`), the fixer is waiting on the user. Tell the user
   which command is waiting — a nudge cannot land until the prompt is answered.
2. Otherwise nudge it with **SendMessage**, and nudge again on the next tick.
3. Kill or relaunch a fixer only after **AskUserQuestion**: a second fixer in the same worktree edits
   under the first and corrupts the branch silently.

## 4. Report and schedule

Print the collector's `report`, filling each `<outcome>` placeholder. Then schedule with
**ScheduleWakeup** exactly as `wake` says; `null` (dry-run) means schedule nothing. The wake is
a fallback heartbeat — subagent completions re-invoke the loop and are the responsive path.

If a subagent returned `blocked`, surface it with **AskUserQuestion only after** the wake is
scheduled — asking first would leave the loop unscheduled and halt the stage on one question.

## Important

- Never merge pull requests — that is `/pr-ship`.
- Never touch PRs lacking the pipeline label. The collector only lists labelled ones.
- Never `git push --force`, `git reset --hard`, or commit to `<base>`.
- Never remove a worktree; this stage only works inside them.
- Never resolve a review thread that was not actually addressed (fixed or answered with
  reasoning).
- Never call **AskUserQuestion** before the wake is scheduled.
