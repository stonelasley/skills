---
description: Groom the GitHub issue backlog for agent readiness. Scans issues created or updated in a recent window (default 24h), and for each either applies the `ready-for-agent` label (if an autopilot could run it unattended) or posts clarifying questions. Runs fully autonomously — safe for /loop or a scheduled task.
---

## User Input

```text
$ARGUMENTS
```

## Purpose

Keep the backlog agent-ready. On each run this command scans recent open issues,
decides whether each is ready for the autopilot agent (`/start-issue`) to pick up
end-to-end **unattended**, and takes exactly one action
per issue: apply the `ready-for-agent` label, post one clarifying comment, or skip.

It runs **fully autonomously** — no confirmation gate — so it can be driven from
`/loop` or a scheduled task. All GitHub operations use the `gh` CLI.

The ready label is `labels.ready` from `node "${CLAUDE_PLUGIN_ROOT}/lib/config.mjs"` (default
`ready-for-agent`; substitute it wherever this file says `ready-for-agent`). If
`.factory/groom-backlog.md` exists in the repo, read it: it adds this repo's readiness rules. It only ever **labels** or **comments** — it never
edits bodies, closes, assigns, or touches PRs.

## Window argument

Parse `$ARGUMENTS` for the lookback window. Accept `<N>h` or `<N>d` (e.g. `48h`,
`7d`). If empty or unparseable, default to **24h**. Compute an ISO-8601 UTC
timestamp `SINCE` for the start of the window, e.g. in PowerShell:

```
(Get-Date).ToUniversalTime().AddHours(-<N>).ToString("yyyy-MM-ddTHH:mm:ssZ")
```

(For a `<N>d` window use `AddDays(-<N>)`.)

## Preflight

1. Confirm `gh` is authenticated: `gh auth status`. If not, surface the error and stop.
2. Resolve the grooming account login (used for idempotency):
   `gh api user --jq .login` → call it `BOT_LOGIN`.
3. Ensure the label exists (idempotent — ignore "already exists" errors):
   ```bash
   gh label create ready-for-agent --color 0E8A16 --description "Issue is well-specified enough for an autopilot agent to run unattended" 2>/dev/null || true
   ```

## Scan

4. List candidate issues — open only, never PRs, created or updated in the window:
   ```bash
   gh api "repos/{owner}/{repo}/issues?state=open&since=<SINCE>&per_page=100" \
     --jq '.[] | select(.pull_request | not) | {number, title, url: .html_url}'
   ```
   If the list is empty, report "No issues updated in the last <window>." and stop.

## Per-issue assessment

For each candidate, fetch the full issue once:

```bash
gh api repos/{owner}/{repo}/issues/<n>            # number, title, body, labels, user.login
gh api repos/{owner}/{repo}/issues/<n>/comments   # user.login, body, created_at
```

(REST: `gh issue view` needs GraphQL, which some environments refuse.)

### Step A — idempotency guard (check before assessing)

- Find the most recent comment whose `body` contains the marker
  `<!-- groom-backlog:clarify -->` (these are this command's own clarifying
  comments).
- If such a comment exists **and** no comment authored by anyone other than
  `BOT_LOGIN` has a later `created_at` → the author has not answered the open
  questions yet. **Skip** this issue (verdict: `skipped — awaiting reply`). Do not
  re-comment.
- Otherwise (the author has replied since the marker, or there is no prior marked
  comment) → proceed to Step B and re-assess fresh.

### Step B — the autopilot-runnable gates

Read the body + comments together. The issue is **ready** only if **all** gates pass:

1. **Clear problem/goal** — a stated outcome or behavior change, not just a title.
2. **Concrete acceptance criteria** — testable "done" conditions: an explicit
   list, or behavior specific enough to derive tests from.
3. **Located in the codebase** — names the affected area(s) an agent can find:
   projects, files, endpoints, or entities.
4. **No unanswered product decisions** — no open "should it do X or Y?" choices
   that require a human call.

Judge substantively, not by keyword presence — a terse issue that genuinely nails
all four passes; a long rambling one with an open design question fails gate 4.

### Step C — take one action

- **All gates pass** → `gh api -X POST repos/{owner}/{repo}/issues/<n>/labels -f 'labels[]=ready-for-agent'`
  (no-op if already present). Verdict: `ready`.
- **Any gate fails** → post one clarifying comment (verdict: `clarified`). Do
  **not** apply the label. Body format:
  ```
  <!-- groom-backlog:clarify -->
  Thanks for filing this! Before an agent can pick it up unattended, a few things need clarifying:

  - <specific question for each failed gate — reference the gate concretely>
  - ...

  Once these are addressed I'll re-check and mark it `ready-for-agent`.
  ```
  Post with:
  ```bash
  gh api repos/{owner}/{repo}/issues/<n>/comments -f body="$(cat <<'EOF'
  <comment body>
  EOF
  )"
  ```
  Ask only about the gates that actually failed. Make each question specific to
  this issue (e.g. "Which endpoint/handler should this live in?"), never a generic
  template dump.

## Output

End the run with a summary table and counts:

```
#<num>  <title>            <verdict>              <action>
1298    Add void SO endpoint   ready               labeled ready-for-agent
1301    Improve invoicing      clarified           posted 3 questions
1305    Port sundry apply      skipped — awaiting reply   none
```

Then: `Groomed N issues in the last <window>: X ready, Y clarified, Z skipped.`

## Important

- Only **label** and **comment**. Never edit bodies, close, assign, or touch PRs.
- One action per issue per run — labeled issues are not also commented on.
- The `<!-- groom-backlog:clarify -->` marker is load-bearing for idempotency;
  always include it verbatim at the top of every clarifying comment.
- If `gh` is unauthenticated or a call fails, surface the error and stop — do not
  modify config to work around it.
