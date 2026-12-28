---
name: unblocking-conflicted-prs
description: Bring a stalled pull request back to a mergeable, reviewable state by merging the base branch into it. Use when GitHub reports CONFLICTING / mergeStateStatus DIRTY / "This branch has conflicts that must be resolved", when `git merge` stops with "Automatic merge failed; fix conflicts", or when the working tree still has `<<<<<<<` markers.
---

# Unblocking Conflicted PRs

Resolving the markers is the small half of this job. Git flags the places where two branches edited the
same lines; it says nothing about the far larger set of changes that combined *cleanly* and now contradict
each other. A merge with zero remaining markers, a clean build, and a stale test suite is the normal way a
broken merge ships.

Treat the marker list as the start of the work list, and the full test suite as the thing that actually
decides whether the merge is correct.

## Establish ground truth before merging anything

The branch you are about to merge into is frequently not the branch the PR is built from.

```bash
# REST (gh pr … needs GraphQL, which some environments block). mergeable: true/false/null (not computed yet)
gh api "repos/{owner}/{repo}/pulls?state=open&head=$(gh api repos/{owner}/{repo} --jq .owner.login):$(git branch --show-current)" \
  --jq '.[] | {number, base: .base.ref}'
gh api repos/{owner}/{repo}/pulls/<n> --jq '{mergeable, mergeable_state}'
git fetch origin --prune
git merge --ff-only "origin/$(git branch --show-current)"   # sync local to the PR's actual head
git rev-list --left-right --count "origin/$BASE"...HEAD     # confirm the divergence you expect
```

**The fast-forward is not optional.** A worktree can sit many commits behind its own remote, and those
commits routinely contain earlier conflict resolutions where someone already chose between two behaviors.
Merging into a stale head re-litigates settled decisions, discards them silently, and produces a branch
that will not push. If `--ff-only` refuses, someone pushed work that is not in your tree — reconcile that
first; never force past it.

Start from a clean tree, and confirm the base branch from the PR rather than assuming `master`.

## Inventory, then resolve by kind

```bash
git merge "origin/$BASE"
git diff --name-only --diff-filter=U        # this is the work list
```

Scan the list for generated artifacts first — OpenAPI contracts, generated clients, lockfiles, schema
dumps. **Never hand-merge a generated file.** Take the base version and regenerate it; a removal and an
addition look identical in a red check.

For everything else, the resolution follows the *kind* of collision, and picking a side is only one of them:

| What the hunk shows | Resolution |
|---|---|
| One behavior implemented two different ways | Pick the side with the stronger guarantee. Read both fully; do not blend them |
| Each side added a different member to one file | Keep both |
| Colliding `using` / import blocks | Keep the union, then drop any the merged file no longer references |
| `add/add` on a test file | Union the tests — tests are additive assertions, not alternatives |
| Both sides added a helper with the same name | Union, then **rename both** (see below) |
| Both sides override the same abstract member | Exactly one override survives; merge the two bodies |
| Fixture or setup block differs | Union what each side *seeds*, not just the tests that read it |

**Default for production logic is pick-a-side; default for tests is union.** Deleting a test because it
sat on the losing side of a hunk removes coverage nobody agreed to remove.

### The overload trap

Two branches independently adding a `Build(...)`/`Create(...)` test helper is common, and the merged names
collide. Identical signatures fail the build, which is the safe outcome. The dangerous case is signatures
that differ only by an optional parameter — `Build(string)` and `Build(string, string = ...)` both compile,
and the call `Build("x")` silently binds to the one without optionals. Every existing call site retargets
to a helper that means something else, and the tests keep passing while asserting nothing.

After any union, give each helper a name that states what its argument is.

## Markers gone is not resolved

Editing the markers out leaves the path unmerged. Stage every resolved file and confirm the list is empty:

```bash
git add <resolved paths>
git diff --name-only --diff-filter=U        # must print nothing
```

## Verify with the full suite, not the touched files

Run the repo's full build and test commands — `commands.build` and `commands.test` from
`node "${CLAUDE_PLUGIN_ROOT}/lib/config.mjs"`, or whatever CLAUDE.md names when those are null.

The merge's real defects surface in files that never conflicted: the base branch changes a contract, the
branch changes a test that asserts the old contract, git merges both without complaint, and only the test
run disagrees. Scoping the run to files you edited is how that reaches review.

When something fails, attribute it before changing it:

- Did this branch touch that area at all? `git diff --name-only $(git merge-base origin/$BASE HEAD) HEAD`
- Re-run the failing tests in isolation. Cold-start timeouts and first-run flake are common, and a test
  that takes seconds on the first pass and milliseconds on the second was never a merge regression.
- Fix what the merge broke. Do not repair unrelated pre-existing failures inside a conflict-resolution PR —
  say so instead.

Where a failure is a genuine contract collision, reconcile the *intent* of both sides rather than deleting
the losing assertion, and record the decision in the merge commit message.

## Format, commit, push

Formatting is often a CI gate and can be slow — run `commands.format` (or the repo's formatter) and
wait for it rather than skipping to the commit.

```bash
git commit                   # state which side won on any semantic conflict, and why
git push
gh api repos/{owner}/{repo}/pulls/<n> --jq '{mergeable, mergeable_state}'   # null = still computing; re-ask
```

Follow the repo's CLAUDE.md for encoding, generated files and what to stage with code. If
`.factory/unblocking-conflicted-prs.md` exists, read it before resolving: it holds this repo's
conflict rules.

Confirm `mergeable` is now `true` (REST; `MERGEABLE` in GraphQL), not `false`/`CONFLICTING`, before reporting the PR unblocked.

## Red flags

- "No markers left, so the merge is done"
- "It builds, so it merged correctly"
- "I only need to run the tests for the files I touched"
- "That failure looks unrelated" — said without checking whether the branch touches that area
- Reaching for `git checkout --ours/--theirs <file>` to move faster: it takes the whole file and throws
  away the other side's cleanly-merged hunks in it
- Merging into a branch you have not fast-forwarded to its remote
