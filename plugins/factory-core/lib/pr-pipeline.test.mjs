// Tests for the PR pipeline stage logic (/pr-unblock, /pr-review, /pr-ship).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    formatReviewMarker,
    latestReviewMarker,
    ciState,
    reviewAssessment,
    shipAssessment,
    chooseShipCandidate,
    unblockReason,
    parseStageArgs,
    stageWake,
    issueForPr,
    needsWorkRounds,
    maxReviewRounds,
    formatClaimMarker,
    activeClaim,
    formatEscalationMarker,
    latestEscalation,
    fixerModel,
    needsAdoption,
    PIPELINE_LABEL,
    AUTOPILOT_MARKER,
} from './pr-pipeline.mjs';

const SHA = 'abc1234def';
const GREEN = [{ conclusion: 'SUCCESS' }, { conclusion: 'NEUTRAL' }, { state: 'SUCCESS' }];

function greenPr(over = {}) {
    return {
        number: 100,
        headRefOid: SHA,
        headRefName: '02500-some-slug',
        isDraft: false,
        mergeable: 'MERGEABLE',
        reviewDecision: null,
        statusCheckRollup: GREEN,
        body: '',
        ...over,
    };
}

// ── marker round-trip ────────────────────────────────────────────────────────────

test('the marker round-trips through a comment body', () => {
    const body = `Reviewed, no findings.\n\n${formatReviewMarker({ sha: SHA, verdict: 'ok' })}`;
    assert.deepEqual(latestReviewMarker([body]), { sha: SHA, verdict: 'ok', critical: 0, high: 0, e2e: null });
});

test('the LAST marker wins — a re-review supersedes the old verdict', () => {
    const bodies = [
        formatReviewMarker({ sha: 'older11', verdict: 'needs-work', critical: 1, high: 2 }),
        'a human comment in between',
        formatReviewMarker({ sha: SHA, verdict: 'ok' }),
    ];
    assert.equal(latestReviewMarker(bodies).verdict, 'ok');
    assert.equal(latestReviewMarker(bodies).sha, SHA);
});

test('no marker in any comment means null, not a guess', () => {
    assert.equal(latestReviewMarker(['just words', '<!-- unrelated html comment -->']), null);
    assert.equal(latestReviewMarker([]), null);
});

// ── ciState ──────────────────────────────────────────────────────────────────────

test('all-passing rollup is green; SKIPPED and NEUTRAL do not block', () => {
    assert.equal(ciState([{ conclusion: 'SUCCESS' }, { conclusion: 'SKIPPED' }, { conclusion: 'NEUTRAL' }]), 'green');
});

test('one failure makes the rollup red whatever else passed', () => {
    assert.equal(ciState([{ conclusion: 'SUCCESS' }, { conclusion: 'FAILURE' }]), 'red');
    assert.equal(ciState([{ state: 'FAILURE' }]), 'red');
    assert.equal(ciState([{ conclusion: 'TIMED_OUT' }]), 'red');
});

test('an in-progress check is pending, and an empty rollup is none (treated as not-green)', () => {
    assert.equal(ciState([{ status: 'IN_PROGRESS', conclusion: null }, { conclusion: 'SUCCESS' }]), 'pending');
    assert.equal(ciState([{ state: 'PENDING' }]), 'pending');
    assert.equal(ciState([]), 'none');
});

// ── reviewAssessment ─────────────────────────────────────────────────────────────

test('a green, unreviewed PR is reviewed', () => {
    assert.deepEqual(reviewAssessment(greenPr()), { action: 'review', why: 'never reviewed' });
});

test('drafts, conflicts, red CI and human changes-requested are another stage\'s problem', () => {
    assert.equal(reviewAssessment(greenPr({ isDraft: true })).action, 'skip');
    assert.equal(reviewAssessment(greenPr({ mergeable: 'CONFLICTING' })).action, 'skip');
    assert.equal(reviewAssessment(greenPr({ statusCheckRollup: [{ conclusion: 'FAILURE' }] })).action, 'skip');
    assert.equal(reviewAssessment(greenPr({ reviewDecision: 'CHANGES_REQUESTED' })).action, 'skip');
});

test('pending CI and open threads mean wait, not skip', () => {
    assert.equal(reviewAssessment(greenPr({ statusCheckRollup: [{ state: 'PENDING' }] })).action, 'wait');
    assert.equal(reviewAssessment(greenPr(), { unresolvedThreadCount: 2 }).action, 'wait');
});

test('a sha-matching ok marker skips; new commits re-review', () => {
    const ok = { sha: SHA, verdict: 'ok', critical: 0, high: 0 };
    assert.equal(reviewAssessment(greenPr(), { marker: ok }).action, 'skip');
    assert.equal(reviewAssessment(greenPr({ headRefOid: 'fff9999' }), { marker: ok }).action, 'review');
});

test('needs-work at the same sha with zero threads re-reviews instead of deadlocking', () => {
    // The addresser pushed back: replied and resolved every thread without changing code.
    // The verdict must be re-earnable or the PR is stuck forever.
    const nw = { sha: SHA, verdict: 'needs-work', critical: 1, high: 0 };
    assert.deepEqual(reviewAssessment(greenPr(), { marker: nw }),
        { action: 'review', why: 're-review after pushback' });
});

// ── review rounds, claims, escalation ────────────────────────────────────────────

const NOW = Date.parse('2026-09-14T12:00:00Z');
const OLD_NW = { sha: 'older11', verdict: 'needs-work', critical: 0, high: 2 };
const claimAt = (sha, id, createdAt) => ({ body: formatClaimMarker({ sha, id }), createdAt });

test('rounds count distinct needs-work shas; ok markers and a duplicate at one sha add nothing', () => {
    const bodies = [
        formatReviewMarker({ sha: 'a111111', verdict: 'needs-work' }),
        formatReviewMarker({ sha: 'a111111', verdict: 'needs-work' }),
        'chatter',
        formatReviewMarker({ sha: 'b222222', verdict: 'needs-work' }),
        formatReviewMarker({ sha: 'c333333', verdict: 'ok' }),
    ];
    assert.equal(needsWorkRounds(bodies), 2);
    assert.equal(needsWorkRounds([]), 0);
});

test('hotfix PRs escalate after one needs-work round, everything else after three', () => {
    assert.equal(maxReviewRounds(greenPr()), 3);
    assert.equal(maxReviewRounds(greenPr({ labels: [{ name: 'hotfix' }] })), 1);
});

test('at the round cap a new sha escalates instead of reviewing', () => {
    assert.deepEqual(reviewAssessment(greenPr(), { marker: OLD_NW, rounds: 3 }),
        { action: 'escalate', why: '3 needs-work rounds' });
    assert.equal(reviewAssessment(greenPr(), { marker: OLD_NW, rounds: 2 }).action, 'review');
    assert.equal(reviewAssessment(greenPr({ labels: [{ name: 'hotfix' }] }), { marker: OLD_NW, rounds: 1 }).action,
        'escalate');
});

test('an escalation already posted at the head sha waits on the human instead of re-asking', () => {
    assert.deepEqual(reviewAssessment(greenPr(), { marker: OLD_NW, rounds: 3, escalation: { sha: SHA, rounds: 3 } }),
        { action: 'skip', why: 'escalated, awaiting human' });
});

test('--extra-round lifts the cap', () => {
    assert.equal(reviewAssessment(greenPr(), { marker: OLD_NW, rounds: 5, extraRound: true }).action, 'review');
});

test('re-review after pushback is not capped: it adjudicates replies, it does not re-scan', () => {
    const nw = { sha: SHA, verdict: 'needs-work', critical: 0, high: 1 };
    assert.equal(reviewAssessment(greenPr(), { marker: nw, rounds: 3 }).why, 're-review after pushback');
});

test('a live claim at the head sha makes every other session wait', () => {
    assert.deepEqual(reviewAssessment(greenPr(), { claim: { sha: SHA, id: 'deadbeef' } }),
        { action: 'wait', why: 'review in progress (claimed)' });
});

test('a claim is live only at its sha, inside the ttl, and until a marker for that sha follows it', () => {
    assert.deepEqual(activeClaim([claimAt(SHA, 'deadbeef', '2026-09-14T11:00:00Z')], SHA, NOW),
        { sha: SHA, id: 'deadbeef', createdAt: '2026-09-14T11:00:00Z' });
    assert.equal(activeClaim([claimAt('other99', 'deadbeef', '2026-09-14T11:00:00Z')], SHA, NOW), null);
    assert.equal(activeClaim([claimAt(SHA, 'deadbeef', '2026-09-14T09:00:00Z')], SHA, NOW), null);
    const verdictFollows = { body: formatReviewMarker({ sha: SHA, verdict: 'ok' }), createdAt: '2026-09-14T11:30:00Z' };
    assert.equal(activeClaim([claimAt(SHA, 'deadbeef', '2026-09-14T11:00:00Z'), verdictFollows], SHA, NOW), null);
});

test('when two sessions claim the same sha the earliest claim wins', () => {
    const comments = [claimAt(SHA, 'aaaaaaaa', '2026-09-14T11:00:00Z'), claimAt(SHA, 'bbbbbbbb', '2026-09-14T11:00:04Z')];
    assert.equal(activeClaim(comments, SHA, NOW).id, 'aaaaaaaa');
});

test('the escalation marker round-trips and the latest wins', () => {
    const bodies = [formatEscalationMarker({ sha: 'older11', rounds: 3 }), formatEscalationMarker({ sha: SHA, rounds: 4 })];
    assert.deepEqual(latestEscalation(bodies), { sha: SHA, rounds: 4 });
    assert.equal(latestEscalation(['nothing here']), null);
});

test('claim and escalation comments are never read as review markers', () => {
    const bodies = [formatClaimMarker({ sha: SHA, id: 'deadbeef' }), formatEscalationMarker({ sha: SHA, rounds: 3 })];
    assert.equal(latestReviewMarker(bodies), null);
    assert.equal(needsWorkRounds(bodies), 0);
});

// ── fixerModel ───────────────────────────────────────────────────────────────────

test('RISK-labelled PRs get opus fixers, matched case-insensitively; everything else sonnet', () => {
    assert.equal(fixerModel(greenPr({ labels: [{ name: 'dev-manager' }, { name: 'RISK' }] })), 'opus');
    assert.equal(fixerModel(greenPr({ labels: [{ name: 'risk' }] })), 'opus');
    assert.equal(fixerModel(greenPr({ labels: [{ name: 'dev-manager' }] })), 'sonnet');
    assert.equal(fixerModel(greenPr()), 'sonnet');
});

// ── shipAssessment ───────────────────────────────────────────────────────────────

const OK_MARKER = { sha: SHA, verdict: 'ok', critical: 0, high: 0, e2e: 'pass' };

test('a green, clean, ok-reviewed, human-approved PR ships', () => {
    assert.deepEqual(shipAssessment(greenPr({ reviewDecision: 'APPROVED' }), { marker: OK_MARKER }),
        { ok: true, blockers: [] });
});

test('unknown review-thread state (null) blocks the ship', () => {
    assert.deepEqual(shipAssessment(greenPr({ reviewDecision: 'APPROVED' }), { marker: OK_MARKER, unresolvedThreadCount: null }).blockers,
        ['review-thread state unknown']);
});

test('without a human approval the ship blocks — the pipeline cannot approve its own PRs', () => {
    assert.deepEqual(shipAssessment(greenPr(), { marker: OK_MARKER }).blockers, ['awaiting human approval']);
});

test('an ok verdict without E2E proof blocks — CI never runs the container suite', () => {
    assert.deepEqual(
        shipAssessment(greenPr({ reviewDecision: 'APPROVED' }), { marker: { ...OK_MARKER, e2e: null } }).blockers,
        ['e2e not verified']);
    assert.deepEqual(
        shipAssessment(greenPr({ reviewDecision: 'APPROVED' }), { marker: { ...OK_MARKER, e2e: 'waived' } }),
        { ok: true, blockers: [] });
});

test('the e2e field round-trips through the marker, and its absence parses as null', () => {
    const withE2e = formatReviewMarker({ sha: SHA, verdict: 'ok', critical: 0, high: 0, e2e: 'pass' });
    assert.equal(latestReviewMarker([withE2e]).e2e, 'pass');
    const legacy = formatReviewMarker({ sha: SHA, verdict: 'ok', critical: 0, high: 0 });
    assert.equal(latestReviewMarker([legacy]).e2e, null);
});

test('every failed gate is named as a blocker, none short-circuits the others', () => {
    const { ok, blockers } = shipAssessment(
        greenPr({ isDraft: true, mergeable: 'CONFLICTING', statusCheckRollup: [{ conclusion: 'FAILURE' }] }),
        { unresolvedThreadCount: 3 });
    assert.equal(ok, false);
    assert.deepEqual(blockers,
        ['draft', 'mergeable=CONFLICTING', 'ci=red', 'awaiting human approval', '3 unresolved thread(s)',
            'never reviewed']);
});

test('a stale or needs-work review blocks the merge', () => {
    assert.deepEqual(
        shipAssessment(greenPr({ headRefOid: 'fff9999', reviewDecision: 'APPROVED' }), { marker: OK_MARKER })
            .blockers,
        ['review stale (new commits)']);
    assert.deepEqual(
        shipAssessment(greenPr({ reviewDecision: 'APPROVED' }), { marker: { ...OK_MARKER, verdict: 'needs-work' } })
            .blockers,
        ['verdict=needs-work']);
});

test('ship picks exactly one candidate, oldest PR number first', () => {
    assert.equal(chooseShipCandidate([{ pr: 210, ok: true }, { pr: 205, ok: true }, { pr: 201, ok: false }]).pr, 205);
    assert.equal(chooseShipCandidate([{ pr: 201, ok: false }]), null);
    assert.equal(chooseShipCandidate([]), null);
});

// ── unblockReason ────────────────────────────────────────────────────────────────

test('conflict outranks review outranks checks', () => {
    assert.equal(unblockReason(greenPr({ mergeable: 'CONFLICTING', reviewDecision: 'CHANGES_REQUESTED' })), 'conflict');
    assert.equal(unblockReason(greenPr({ reviewDecision: 'CHANGES_REQUESTED', statusCheckRollup: [{ conclusion: 'FAILURE' }] })), 'review');
    assert.equal(unblockReason(greenPr({ statusCheckRollup: [{ conclusion: 'FAILURE' }] })), 'checks');
});

test('unresolved threads trigger review; a healthy PR triggers nothing', () => {
    assert.equal(unblockReason(greenPr(), { unresolvedThreadCount: 1 }), 'review');
    assert.equal(unblockReason(greenPr()), null);
});

test('a draft with an unresolved-findings block is unblock work', () => {
    const body = '## Unresolved Critical/High code-review findings\n- [ ] something';
    assert.equal(unblockReason(greenPr({ isDraft: true, body })), 'draft-findings');
});

// ── parseStageArgs ───────────────────────────────────────────────────────────────

test('each stage parses with scope and flags', () => {
    assert.deepEqual(parseStageArgs('review --pr 210,205 --dry-run'),
        { stage: 'review', prNumbers: [205, 210], live: false, dryRun: true, extraRound: false, error: null });
    assert.deepEqual(parseStageArgs('ship --live'),
        { stage: 'ship', prNumbers: null, live: true, dryRun: false, extraRound: false, error: null });
    assert.equal(parseStageArgs('unblock').error, null);
});

test('unknown stages and stray tokens abort instead of falling through', () => {
    assert.ok(parseStageArgs('').error);
    assert.ok(parseStageArgs('merge').error);
    assert.ok(parseStageArgs('ship --force').error);
    assert.ok(parseStageArgs('review --pr banana').error);
});

test('--live is refused outside ship — a mistyped stage cannot arm a merge', () => {
    assert.ok(parseStageArgs('review --live').error);
});

test('--extra-round is review-only and needs an explicit --pr scope', () => {
    assert.equal(parseStageArgs('review --pr 3017 --extra-round').extraRound, true);
    assert.ok(parseStageArgs('review --extra-round').error);
    assert.ok(parseStageArgs('unblock --pr 3017 --extra-round').error);
});

// ── stageWake ────────────────────────────────────────────────────────────────────

test('actionable work heartbeats at 1200s, CI-waiting at 900s, idle at 3600s', () => {
    assert.deepEqual(stageWake({ actionable: 1 }), { delaySeconds: 1200 });
    assert.deepEqual(stageWake({ waiting: 2 }), { delaySeconds: 900 });
    assert.deepEqual(stageWake({}), { delaySeconds: 3600 });
});

test('a delivered --pr scope stops; a dry run schedules nothing', () => {
    assert.deepEqual(stageWake({ scopeComplete: true, actionable: 5 }), { stop: true });
    assert.equal(stageWake({ dryRun: true, actionable: 5 }), null);
});

// ── issueForPr ───────────────────────────────────────────────────────────────────

test('the delivered issue comes from the branch name, or null for foreign branches', () => {
    assert.equal(issueForPr({ headRefName: '02500-some-slug' }), 2500);
    assert.equal(issueForPr({ headRefName: 'copilot/fix-thing' }), null);
});

// ── adoption ─────────────────────────────────────────────────────────────────────

test('an engine-opened PR without the pipeline label needs adoption', () => {
    assert.equal(needsAdoption(greenPr({ body: `Closes #2500\n\n${AUTOPILOT_MARKER}`, labels: [] })), true);
});

test('an already-labelled engine PR does not need adoption', () => {
    const pr = greenPr({ body: AUTOPILOT_MARKER, labels: [{ name: PIPELINE_LABEL }] });
    assert.equal(needsAdoption(pr), false);
});

test('a hand-made PR on an <issue>-<slug> branch is never adopted', () => {
    // Same branch shape as an engine PR; only the marker distinguishes them.
    assert.equal(needsAdoption(greenPr({ headRefName: '03333-release-monitor', body: 'Closes #3333', labels: [] })), false);
    assert.equal(needsAdoption(greenPr({ body: null, labels: null })), false);
    assert.equal(needsAdoption(null), false);
});
