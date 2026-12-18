// Tests for the tick collector's decision logic (#2525).
//
// The rules under test used to be prose in `.claude/commands/dev-manager.md`, re-executed by
// the model every tick. Roughly half that document was defensive paragraphs about
// hand-execution mistakes; each of those is now an assertion here instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    normalizeBranchUnion,
    deriveInFlight,
    dispatchSlots,
    chooseWake,
    CONCURRENCY_CAP,
} from './dev-manager-select.mjs';
import { renderReport, worktreePaths } from './dev-manager-tick.mjs';

// ── branch normalization ─────────────────────────────────────────────────────────
// `git worktree list --porcelain` emits `branch refs/heads/<name>`, never a bare name. The
// old doc spent a paragraph warning the model about that.

const PORCELAIN = [
    'worktree C:/repo',
    'HEAD abc',
    'branch refs/heads/master',
    '',
    'worktree C:/repo/.claude/worktrees/02116-slug',
    'HEAD def',
    'branch refs/heads/02116-slug',
    '',
    'worktree C:/repo/.claude/worktrees/detached',
    'HEAD 999',
    'detached',
    '',
].join('\n');

test('the branch union strips refs/heads/ and the git branch markers', () => {
    const union = normalizeBranchUnion({
        worktreePorcelain: PORCELAIN,
        branchList: '* master\n  02116-slug\n+ 2176-field-value-override-bug\n',
    });
    assert.deepEqual(union.sort(), ['02116-slug', '2176-field-value-override-bug', 'master']);
});

test('a detached worktree contributes no branch', () => {
    const union = normalizeBranchUnion({ worktreePorcelain: PORCELAIN, branchList: '' });
    assert.deepEqual(union.sort(), ['02116-slug', 'master']);
});

test('a detached-HEAD pseudo-name from git branch --list is not a branch', () => {
    const union = normalizeBranchUnion({ branchList: '* (HEAD detached at 1a2b3c4)\n  master\n' });
    assert.deepEqual(union, ['master']);
});

test('worktreePaths maps each branch to its checkout', () => {
    const paths = worktreePaths(PORCELAIN);
    assert.equal(paths.get('02116-slug'), 'C:/repo/.claude/worktrees/02116-slug');
    assert.equal(paths.get('master'), 'C:/repo');
});

// ── in-flight derivation ─────────────────────────────────────────────────────────

const OPEN = { 2116: 'open', 2200: 'open', 2300: 'open', 2400: 'closed' };

test('a branch for an open issue with no PR is in flight', () => {
    assert.deepEqual(deriveInFlight({ branches: ['02116-slug'], issueStates: OPEN }), [2116]);
});

test('a branch whose issue already has a PR is not in flight', () => {
    assert.deepEqual(deriveInFlight({
        branches: ['02116-slug'], issueStates: OPEN, openPrIssueNumbers: [2116],
    }), []);
    assert.deepEqual(deriveInFlight({
        branches: ['02116-slug'], issueStates: OPEN, mergedPrIssueNumbers: [2116],
    }), []);
});

test('a branch for a closed issue is not in flight', () => {
    assert.deepEqual(deriveInFlight({ branches: ['02400-done'], issueStates: OPEN }), []);
});

test('branches that encode no issue number are ignored', () => {
    assert.deepEqual(deriveInFlight({ branches: ['master', 'copilot/fix-thing'], issueStates: OPEN }), []);
});

// This is the whole mechanism by which the watchdog frees a slot. Without it two stalls would
// drive dispatch to zero permanently.
test('a stalled lane stops consuming a slot', () => {
    const args = { branches: ['02116-a', '02200-b'], issueStates: OPEN };
    assert.deepEqual(deriveInFlight(args), [2116, 2200]);
    assert.deepEqual(deriveInFlight({ ...args, stalledBranchNumbers: [2116] }), [2200]);
});

test('the concurrency cap is global and yields the remaining slots', () => {
    assert.equal(CONCURRENCY_CAP, 2);
    assert.equal(dispatchSlots({ inFlightCount: 0 }), 2);
    assert.equal(dispatchSlots({ inFlightCount: 1 }), 1);
    assert.equal(dispatchSlots({ inFlightCount: 2 }), 0);
    assert.equal(dispatchSlots({ inFlightCount: 5 }), 0, 'never negative');
});

test('a preflight guard skips dispatch entirely', () => {
    assert.equal(dispatchSlots({ inFlightCount: 0, skipDispatch: true }), 0);
});

// ── wake ─────────────────────────────────────────────────────────────────────────

test('pending work wakes at the 1200s fallback heartbeat, idle at 3600s', () => {
    assert.deepEqual(chooseWake({ pendingWork: true }), { delaySeconds: 1200 });
    assert.deepEqual(chooseWake({ pendingWork: false }), { delaySeconds: 3600 });
});

test('a delivered scope stops the loop instead of polling an empty set', () => {
    assert.deepEqual(chooseWake({ scopeComplete: true, pendingWork: true }), { stop: true });
});

test('a dry run schedules nothing at all', () => {
    assert.equal(chooseWake({ dryRun: true, pendingWork: true }), null);
    assert.equal(chooseWake({ dryRun: true, scopeComplete: true }), null);
});

// ── report ───────────────────────────────────────────────────────────────────────

const BASE_REPORT = {
    now: Date.parse('2026-08-19T12:00:00Z'),
    dryRun: false, scope: null,
    issues: [{ number: 1 }, { number: 2 }], selected: [{ number: 1 }],
    assigned: [], dispatch: [], skippedCandidates: [], inFlight: [],
    stalled: [], guards: [],
    ungroomed: [], blocked: [], issueStates: {}, mergedPrIssueNumbers: [],
    ownedOpenPrCount: 0, outOfScopePrCount: 0,
};

test('the report is one screen and leads with the wall-clock time', () => {
    const text = renderReport(BASE_REPORT);
    assert.match(text, /^Dev Manager — 2026-08-19T12:00:00\.000Z$/m);
    assert.ok(text.split('\n').length <= 12, 'report must stay one screen');
});

test('the Assigned line is printed even at zero', () => {
    assert.match(renderReport(BASE_REPORT), /^Assigned:   0 held back$/m);
});

test('assigned issues are named with their claimant', () => {
    const text = renderReport({ ...BASE_REPORT, assigned: [{ number: 2454, logins: ['stone'] }] });
    assert.match(text, /Assigned:   1 held back  #2454 @stone/);
});

test('open owned PRs point at the pipeline commands instead of a babysit line', () => {
    const text = renderReport({ ...BASE_REPORT, ownedOpenPrCount: 3 });
    assert.match(text, /PRs open:   3 owned open → \/pr-unblock · \/pr-review · \/pr-ship/);
    assert.doesNotMatch(renderReport(BASE_REPORT), /pr-unblock/);
});

test('a skipped candidate says why', () => {
    const text = renderReport({
        ...BASE_REPORT,
        skippedCandidates: [{ issue: 2400, reason: 'PR #99 already exists' }],
    });
    assert.match(text, /skipped: #2400 PR #99 already exists/);
});

test('a stalled lane is named on the Guards line with whether the marker was written', () => {
    const written = renderReport({ ...BASE_REPORT, stalled: [{ issue: 2116, idleMinutes: 95, marked: true }] });
    assert.match(written, /#2116 stalled 95m — marker written/);
    const dry = renderReport({ ...BASE_REPORT, dryRun: true, stalled: [{ issue: 2116, idleMinutes: 95, marked: false }] });
    assert.match(dry, /marker NOT written \(dry-run\)/);
});

test('epic scope reports the scope and switches the Candidates line', () => {
    const text = renderReport({
        ...BASE_REPORT,
        scope: { kind: 'epic', epic: 2412, issueNumbers: [2413, 2414, 2415] },
        selected: [{ number: 2413 }],
    });
    assert.match(text, /Scope:      epic #2412 — 3 children/);
    // the ready-for-agent count is meaningless once scope bypasses that gate
    assert.match(text, /Candidates: 3 in scope, 1 eligible/);
    assert.doesNotMatch(text, /ready-for-agent/);
});

test('issue scope lists the issues', () => {
    const text = renderReport({
        ...BASE_REPORT, scope: { kind: 'issues', epic: null, issueNumbers: [1234, 9876] },
    });
    assert.match(text, /Scope:      issues #1234 #9876/);
});

test('ungroomed and blocked lines appear only when non-empty', () => {
    assert.doesNotMatch(renderReport(BASE_REPORT), /Ungroomed:|Blocked:/);
    const text = renderReport({ ...BASE_REPORT, ungroomed: [2413], blocked: [2416] });
    assert.match(text, /Ungroomed:  #2413/);
    assert.match(text, /Blocked:    #2416/);
});

test('out-of-scope PRs are counted, not hidden', () => {
    assert.match(renderReport({ ...BASE_REPORT, outOfScopePrCount: 4 }), /4 out of scope, untouched/);
});

test('a dry run says so in the header', () => {
    assert.match(renderReport({ ...BASE_REPORT, dryRun: true }), /\(dry-run\)/);
});

test('long lines are truncated so the report stays one screen', () => {
    const assigned = Array.from({ length: 19 }, (_, i) => ({ number: 2500 + i, logins: ['someone'] }));
    const text = renderReport({ ...BASE_REPORT, assigned });
    assert.match(text, /Assigned:   19 held back/);
    assert.match(text, /\+13 more/);
    assert.ok(text.split('\n').every((l) => l.length < 200), 'no line may run off the screen');
});
