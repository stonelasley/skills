---
name: board-trueup
description: True up the repo's GitHub Projects board so each issue's Status matches its PR state. An issue with an open PR goes to "In review"; one with a merged PR and nothing open goes to "QA", unless it is already in In review, QA or Done. Use whenever the user asks to sync, true up, reconcile, clean up or fix board or issue statuses, says things like "move issues with merged PRs to QA", "anything with an open PR should be in review", "the board is stale" or "statuses are out of date", or wants this on a schedule (e.g. `/loop 1h /board-trueup`). NOT FOR creating issues, grooming readiness labels (groom-backlog) or reviewing PRs.
---

# Board true-up

This brings the repo's Projects v2 board back in line with what the PRs actually say. The board and its status names come from `.factory/config.json` (`board.owner`, `board.ownerType`, `board.number`, `board.statusField`, `board.reviewStatus`, `board.qaStatus`, `board.doneStatus`); with no `board.number` the script exits and says so. People open and merge PRs without moving the card, so the board drifts. This skill closes that gap.

## Rules

These rules apply only to **open** issues. Closed issues are left alone.

| Linked PR state | Current Status | Move to |
|---|---|---|
| Any open, non-draft PR | anything but In review | **In review** |
| Merged PR, no open PR | not In review / QA / Done | **QA** |

- An open PR wins over a merged one. A follow-up fix that is still open means the issue is back under review, even if an earlier PR merged and the card is in QA.
- Draft PRs don't count as "in review". If an issue's only open PRs are drafts, it is reported as skipped and not moved.
- A PR is linked when its body has a closing reference ("Closes #N"). It is also linked when its head branch is `<issue>-<slug>`, zero-padded or not. Some PRs never say "Closes" and only match through the branch name.

## Run it

```bash
python -I "${CLAUDE_PLUGIN_ROOT}/skills/board-trueup/scripts/trueup.py" [--dry-run] [--merged-limit 300] [--json <out>]
```

- The default applies the moves and then reports them. That is what the user asked for, and it is safe to run unattended. Use `--dry-run` when the user wants to see the plan first, or says "what would move".
- `--merged-limit` sets how many recent merged PRs are scanned for branch-name links. Raise it (e.g. 2000) for a one-off deep clean. Closing-reference links are always complete whatever the limit.
- The script looks up the Status field and option IDs by name on every run, so renaming an option on the board fails loudly instead of putting cards in the wrong column.
- It fetches the whole board; a 2,000-issue board takes 1–2 minutes. Give the command a timeout of at least 5 minutes.

The script uses `gh api graphql` directly (`gh project` is missing from some installs), so don't swap it for `gh project item-edit`. Projects v2 has no REST API, so this skill cannot run where GraphQL is refused (cloud sessions); report that and stop.

## Report

Reply in a short form like this, grouped by destination:

```
Moved N issues on <board>:

**→ QA** (merged PR)
- #3331 Erp slice I — In progress (PR #3464)

**→ In review** (open PR)
- #833 Lot sproc → LINQ — Ready (PR #1019, branch-linked)

Skipped: #1234 (only draft PRs open)
```

- Mark branch-only links so the user can spot a wrong match.
- If any update failed, say so with the error. The script exits non-zero when that happens.
- If nothing moved, say so in one line.
- Mention the coverage limits only when they matter. Issues that aren't on the board are never seen, and branch-name links only reach the last `--merged-limit` merged PRs.
