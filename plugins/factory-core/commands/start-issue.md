---
description: "Drive one GitHub issue to a PR autonomously: spec, plan, tests-first implement, review loop, PR. Usage: /start-issue 650"
argument-hint: <github-issue-number>
---

## User Input

```text
$ARGUMENTS
```

## Purpose

End-to-end autopilot for one issue. Moves it to the board's in-progress column (when a board is
configured), then runs the `factory-core:issue-autopilot` Workflow in an isolated worktree, which
assigns the issue, writes spec/plan/tasks, implements test-first, loops code review until no
Critical/High findings remain, and opens a PR carrying the pipeline label. Handles the one
interactive gate the background engine cannot, and notifies you when the PR is up.

If the repo routes some issues to its own workflow (`dispatch.routes` in `.factory/config.json`),
this command still runs the core engine; use the repo's launcher for those issues.

## Autonomy contract

Run the whole path **without user input**. Stop only for the engine's `needs-input` gate, and there
err on the side of asking rather than guessing.

## Steps

### 1. Parse the arguments
`$ARGUMENTS` must contain a numeric GitHub issue number; otherwise stop and ask for one. Capture it
as `<issue#>`.

### 2. Load the repo config
`node "${CLAUDE_PLUGIN_ROOT}/lib/config.mjs"` → keep the JSON as `<config>`. It must parse; if the
command fails, report its error and stop.

### 3. Confirm the issue exists
`gh api repos/{owner}/{repo}/issues/<issue#> --jq '{number,title,state,labels:[.labels[].name]}'` (REST;
`gh issue view` needs GraphQL, which some environments block). If it fails, report and stop. If it is
`closed`, ask whether to continue. Capture `<title>`.

### 4. Move the issue to in-progress (best effort)
Only when `<config>.board.number` is set and GraphQL is available (Projects v2 has no REST API; skip with a note where it is refused). Using `gh api graphql` against Projects v2: find the
issue's item on that project, the single-select field named `board.statusField`, and its
"In Progress" option; set it with `updateProjectV2ItemFieldValue`. If anything cannot be determined
confidently, report "could not update the board (reason)" and continue. Never stop the run for this.

### 5. Launch the engine
Invoking the **Workflow** tool here is the required opt-in:

```
Workflow({ name: 'factory-core:issue-autopilot',
           args: { issue: <issue#>, title: '<title>', models: '<config.dispatch.models>', config: <config> } })
```

If the named launch fails to resolve, use
`Workflow({ scriptPath: '${CLAUDE_PLUGIN_ROOT}/workflows/issue-autopilot.js', args: <same args> })`.
The Workflow tool loads a `scriptPath` only from the working directory or folders added to the
session. If the plugin is not installed (cloud sessions), it must live inside the repo: a committed
copy, a submodule, or a gitignored clone made by the environment's setup script (e.g.
`.factory/vendor/skills/plugins/factory-core`). Never copy the script elsewhere to get past a refusal;
if no in-repo path exists, stop and report that. The launch may need the user's approval.
Capture the returned `runId`. Model presets: `opus-sonnet` (default), `fable-opus`, `none`.

### 6. Handle the return

- **`needs-input`** (`gate: "clarify"`): for each item in `questions` (`{ id, question, options }`)
  ask the user with **AskUserQuestion**, then resume the same run, repeating every launch arg:

  ```
  Workflow({ name: 'factory-core:issue-autopilot',
             args: { ...<launch args>, clarifyAnswers: [{ id, question, answer }, ...] },
             resumeFromRunId: '<runId>' })
  ```
  Carry every prior answer forward on every resume. A resume re-runs the whole planning agent; it
  edits the existing spec in place. Repeat step 6 with the new result.
- **`failed`**: report `phase` and `context`; the worktree is left for inspection. If `context` says
  the agent *returned no result*, offer a resume with `resumeFromRunId` first — it replays the cached
  phases and retries only the dead one. Then notify.
- **`completed`**: notify.

### 7. Notify
Load **PushNotification** via ToolSearch if available, send a notification, and post a chat message.
Both include the PR URL (mark **DRAFT** if `prIsDraft`), `reviewIterations`, the counts of
`residualFindings` and `skippedFindings`, `unverified` (full-suite parts not run, if any), and the `autoAnsweredClarifications` and
`autoResolvedAnalysis` lists so the user can sanity-check the engine's own decisions.

## Important
- The engine works only in `<config.worktreeDir>/<issue#>-<slug>`; never switch the user's branch.
- The review loop is capped at 4 passes; a persistent Critical/High finding ships a **draft** PR
  flagged in its body. Medium/Low findings are reported, not auto-fixed.
- Re-running `/start-issue <issue#>` re-enters the idempotent bootstrap and continues.
