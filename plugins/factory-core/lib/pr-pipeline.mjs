// Pure decision logic for the PR pipeline stages: /pr-unblock, /pr-review, /pr-ship.
//
// The pipeline splits what /dev-manager's babysit step used to do (and adds what it never
// did — critical review and merging) into three independently loopable commands. Each stage
// derives everything from GitHub state on every tick, exactly like the dev-manager collector
// (#2525): no files, no databases, crash-safe by construction.
//
// The stage handoff is GitHub-native because one constraint forbids the obvious design:
// pipeline PRs are authored by the same account `gh` runs as, and GitHub refuses to approve
// your own PR. So "reviewed and looks good" cannot be `reviewDecision: APPROVED`. Instead the
// review stage leaves a machine-readable marker comment binding a verdict to the head SHA it
// reviewed, plus a human-facing label. The ship stage trusts the marker, not the label.

import { branchIssueNumber, hasUnresolvedFindingsBlock } from './dev-manager-select.mjs';
import { CONFIG } from './config.mjs';

// The ownership boundary: every stage lists only PRs carrying this label.
export const PIPELINE_LABEL = CONFIG.labels.pipeline;
// Written into every PR body by issue-autopilot.js (which keeps a verified copy of both values).
export const AUTOPILOT_MARKER = '<!-- issue-autopilot -->';
export const REVIEWED_OK_LABEL = CONFIG.labels.reviewedOk;
export const NEEDS_WORK_LABEL = CONFIG.labels.needsWork;
// Human-applied, matched case-insensitively.
export const RISK_LABEL = CONFIG.labels.risk;
export const HOTFIX_LABEL = CONFIG.labels.hotfix;

// needs-work rounds after which the review stage asks a human instead of reviewing again.
export const MAX_REVIEW_ROUNDS = 3;
export const HOTFIX_MAX_REVIEW_ROUNDS = 1;

// An older claim is abandoned. Covers one review plus the ~1h E2E run an ok verdict needs.
export const CLAIM_TTL_MS = 2 * 60 * 60 * 1000;

// Projects v2 board whose status field carries the QA column; null number = no board move.
export const PROJECT_NUMBER = CONFIG.board.number;
export const QA_STATUS = CONFIG.board.qaStatus;
export const STATUS_FIELD = CONFIG.board.statusField;

// Per-tick action cap. Unblock subagents each run a full build + test cycle and review passes
// are expensive; two at a time bounds machine load the same way the dispatch cap does.
export const MAX_ACTIONS_PER_TICK = 2;

// ── review marker ────────────────────────────────────────────────────────────────
// `<!-- pr-review sha=<oid> verdict=<ok|needs-work> critical=<n> high=<n> -->`
// Posted as a PR comment by the /pr-review tick after the review completes. The SHA binds the
// verdict to the exact code reviewed: any push invalidates it without any state to clean up.

const MARKER_RE = /<!--\s*pr-review\s+sha=([0-9a-fA-F]{7,40})\s+verdict=(ok|needs-work)(?:\s+critical=(\d+)\s+high=(\d+))?(?:\s+e2e=(pass|waived))?\s*-->/;

export function formatReviewMarker({ sha, verdict, critical = 0, high = 0, e2e = null }) {
    const e2ePart = e2e ? ` e2e=${e2e}` : '';
    return `<!-- pr-review sha=${sha} verdict=${verdict} critical=${critical} high=${high}${e2ePart} -->`;
}

/** The most recent marker in a chronologically ordered list of comment bodies, or null. */
export function latestReviewMarker(commentBodies) {
    for (let i = (commentBodies || []).length - 1; i >= 0; i--) {
        const m = MARKER_RE.exec(String(commentBodies[i] || ''));
        if (m) {
            return {
                sha: m[1],
                verdict: m[2],
                critical: m[3] ? Number(m[3]) : 0,
                high: m[4] ? Number(m[4]) : 0,
                e2e: m[5] || null,
            };
        }
    }
    return null;
}

/** needs-work rounds so far: distinct SHAs carrying a needs-work marker. */
export function needsWorkRounds(commentBodies) {
    const shas = new Set();
    for (const body of commentBodies || []) {
        const m = MARKER_RE.exec(String(body || ''));
        if (m && m[2] === 'needs-work') shas.add(m[1]);
    }
    return shas.size;
}

// ── review claim ─────────────────────────────────────────────────────────────────
// `<!-- pr-review-claim sha=<oid> id=<token> -->`, posted before a review starts so another
// session's tick sees the SHA as in progress instead of reviewing it concurrently.

const CLAIM_RE = /<!--\s*pr-review-claim\s+sha=([0-9a-fA-F]{7,40})\s+id=([0-9a-zA-Z]+)\s*-->/;

export function formatClaimMarker({ sha, id }) {
    return `<!-- pr-review-claim sha=${sha} id=${id} -->`;
}

/**
 * The live claim on `sha` in chronologically ordered `{body, createdAt}` comments, or null.
 * The earliest unexpired claim wins; a review marker for the same SHA after it ends it.
 */
export function activeClaim(comments, sha, nowMs = Date.now()) {
    let claim = null;
    for (const c of comments || []) {
        const body = String((c && c.body) || '');
        const m = CLAIM_RE.exec(body);
        if (m) {
            if (!claim && m[1] === sha && nowMs - Date.parse(c.createdAt) < CLAIM_TTL_MS) {
                claim = { sha, id: m[2], createdAt: c.createdAt };
            }
            continue;
        }
        const r = MARKER_RE.exec(body);
        if (claim && r && r[1] === sha) claim = null;
    }
    return claim;
}

// ── escalation ───────────────────────────────────────────────────────────────────
// `<!-- pr-review-escalated sha=<oid> rounds=<n> -->`, posted once when a PR reaches the round
// cap, so later ticks wait on the human instead of asking again.

const ESCALATION_RE = /<!--\s*pr-review-escalated\s+sha=([0-9a-fA-F]{7,40})\s+rounds=(\d+)\s*-->/;

export function formatEscalationMarker({ sha, rounds }) {
    return `<!-- pr-review-escalated sha=${sha} rounds=${rounds} -->`;
}

export function latestEscalation(commentBodies) {
    for (let i = (commentBodies || []).length - 1; i >= 0; i--) {
        const m = ESCALATION_RE.exec(String(commentBodies[i] || ''));
        if (m) return { sha: m[1], rounds: Number(m[2]) };
    }
    return null;
}

// ── labels ───────────────────────────────────────────────────────────────────────

function hasLabel(pr, name) {
    const wanted = name.toLowerCase();
    return ((pr && pr.labels) || []).some((l) => String((l && l.name) || '').toLowerCase() === wanted);
}

// ── adoption ─────────────────────────────────────────────────────────────────────
// The engine labels its own PR at Wrap-up, but that step is an agent instruction and can miss.
// An unlabelled PR is invisible to every stage, so the collector adopts any open PR whose body
// carries the engine's marker. Matching on the marker rather than the branch name matters:
// hand-made PRs use the same `<issue>-<slug>` branch names and must stay outside the pipeline.

/** True when the engine opened this PR and it has not been labelled into the pipeline. */
export function needsAdoption(pr) {
    if (!pr || hasLabel(pr, PIPELINE_LABEL)) return false;
    return String(pr.body || '').includes(AUTOPILOT_MARKER);
}

export function maxReviewRounds(pr) {
    return hasLabel(pr, HOTFIX_LABEL) ? HOTFIX_MAX_REVIEW_ROUNDS : MAX_REVIEW_ROUNDS;
}

/** Model for /pr-unblock's fixer subagent. */
export function fixerModel(pr) {
    return hasLabel(pr, RISK_LABEL) ? 'opus' : 'sonnet';
}

// ── CI state ─────────────────────────────────────────────────────────────────────
// `statusCheckRollup` mixes CheckRun entries ({status, conclusion}) and StatusContext entries
// ({state}). An empty rollup reads as 'none' and is treated like pending everywhere: this
// repo always runs CI, so "no checks yet" means "checks have not been reported yet", not
// "nothing to wait for".

const RED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'ERROR', 'STARTUP_FAILURE']);

export function ciState(rollup) {
    const checks = rollup || [];
    if (checks.length === 0) return 'none';
    let pending = false;
    for (const c of checks) {
        if (!c) continue;
        const outcome = String(c.conclusion || c.state || '').toUpperCase();
        if (RED.has(outcome)) return 'red';
        if (!outcome || outcome === 'PENDING' || outcome === 'EXPECTED') pending = true;
    }
    return pending ? 'pending' : 'green';
}

// ── review stage ─────────────────────────────────────────────────────────────────

/**
 * Whether a PR should be reviewed this tick.
 *
 * Returns `{ action: 'review'|'escalate'|'wait'|'skip', why }`. 'skip' means another stage
 * owns the PR right now (drafts and conflicts belong to /pr-unblock) or a human does; 'wait'
 * means it will become reviewable without anyone acting on it (CI running, another session's
 * claim) or after unblock acts (open threads).
 *
 * A sha-matching needs-work marker with zero open threads does NOT skip: that is the
 * pushback path — the addresser replied and resolved threads without changing code, so the
 * verdict must be re-earned rather than deadlocking the PR forever. It is not capped: it
 * adjudicates replies rather than re-scanning the code.
 *
 * A new SHA on a PR already at its round cap escalates instead of reviewing, unless the run
 * was started with --extra-round.
 */
export function reviewAssessment(pr, {
    unresolvedThreadCount = 0, marker = null, rounds = 0, claim = null, escalation = null, extraRound = false,
} = {}) {
    if (!pr) return { action: 'skip', why: 'missing' };
    if (pr.isDraft) return { action: 'skip', why: 'draft' };
    if (pr.mergeable === 'CONFLICTING') return { action: 'skip', why: 'conflicted' };
    if (pr.reviewDecision === 'CHANGES_REQUESTED') return { action: 'skip', why: 'changes-requested' };
    const ci = ciState(pr.statusCheckRollup);
    if (ci === 'red') return { action: 'skip', why: 'red-ci' };
    if (ci !== 'green') return { action: 'wait', why: 'ci-pending' };
    if (unresolvedThreadCount > 0) return { action: 'wait', why: `${unresolvedThreadCount} unresolved thread(s)` };
    if (claim && claim.sha === pr.headRefOid) return { action: 'wait', why: 'review in progress (claimed)' };
    if (marker && marker.sha === pr.headRefOid) {
        if (marker.verdict === 'ok') return { action: 'skip', why: 'already-reviewed' };
        return { action: 'review', why: 're-review after pushback' };
    }
    if (!extraRound && rounds >= maxReviewRounds(pr)) {
        if (escalation && escalation.sha === pr.headRefOid) return { action: 'skip', why: 'escalated, awaiting human' };
        return { action: 'escalate', why: `${rounds} needs-work rounds` };
    }
    return { action: 'review', why: marker ? 'new commits since last review' : 'never reviewed' };
}

// ── ship stage ───────────────────────────────────────────────────────────────────

/**
 * Whether a PR is mergeable by the pipeline. Every gate is listed as a blocker rather than
 * short-circuiting, so the report can say exactly what a near-miss PR is waiting on.
 */
export function shipAssessment(pr, { unresolvedThreadCount = 0, marker = null } = {}) {
    const blockers = [];
    if (!pr) return { ok: false, blockers: ['missing'] };
    if (pr.isDraft) blockers.push('draft');
    if (pr.mergeable !== 'MERGEABLE') blockers.push(`mergeable=${pr.mergeable || 'UNKNOWN'}`);
    const ci = ciState(pr.statusCheckRollup);
    if (ci !== 'green') blockers.push(`ci=${ci}`);
    if (pr.reviewDecision === 'CHANGES_REQUESTED') blockers.push('changes-requested');
    // The base-branch ruleset requires an approving review from a code owner, and the pipeline's
    // account authors these PRs, so it can never approve them itself. A human approving a
    // `reviewed-ok` PR is the deliberate final gate before merge-and-deploy.
    else if (pr.reviewDecision !== 'APPROVED') blockers.push('awaiting human approval');
    // null: thread state could not be read (no GraphQL and no ccr route) — never merge blind.
    if (unresolvedThreadCount === null) blockers.push('review-thread state unknown');
    else if (unresolvedThreadCount > 0) blockers.push(`${unresolvedThreadCount} unresolved thread(s)`);
    if (!marker) blockers.push('never reviewed');
    else if (marker.sha !== pr.headRefOid) blockers.push('review stale (new commits)');
    else if (marker.verdict !== 'ok') blockers.push('verdict=needs-work');
    // An ok verdict must carry proof the full suite ran: e2e=pass, or e2e=waived for
    // diffs that touch no src/tests. CI filters E2E out, so the review stage is the
    // only place the container suite runs — no proof, no merge.
    else if (marker.e2e !== 'pass' && marker.e2e !== 'waived') blockers.push('e2e not verified');
    return { ok: blockers.length === 0, blockers };
}

/**
 * One PR per tick, oldest (lowest number) first. Each squash-merge can turn the remaining
 * PRs CONFLICTING, so merging a batch would ship one clean merge and N stale mergeability
 * reads; the conflict cascade is /pr-unblock's job to absorb, one merge at a time.
 */
export function chooseShipCandidate(assessed) {
    const ready = (assessed || []).filter((a) => a && a.ok);
    if (ready.length === 0) return null;
    return ready.reduce((min, a) => (a.pr < min.pr ? a : min));
}

// ── unblock stage ────────────────────────────────────────────────────────────────

/**
 * Why a PR needs the unblock stage, or null. Mirrors the old babysit classification —
 * conflict outranks review outranks checks — but counts unresolved review THREADS, not raw
 * comment totals: a thread the addresser resolved after replying stays addressed instead of
 * re-triggering babysitting forever.
 */
export function unblockReason(pr, { unresolvedThreadCount = 0 } = {}) {
    if (!pr) return null;
    if (pr.mergeable === 'CONFLICTING') return 'conflict';
    if (pr.mergeable === 'UNKNOWN') return 'unknown-mergeable';
    if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'review';
    if (unresolvedThreadCount > 0) return 'review';
    if (ciState(pr.statusCheckRollup) === 'red') return 'checks';
    if (pr.isDraft && hasUnresolvedFindingsBlock(pr.body)) return 'draft-findings';
    return null;
}

// ── args ─────────────────────────────────────────────────────────────────────────

const STAGES = new Set(['unblock', 'review', 'ship']);

/**
 * `<stage> [--pr n[,n]] [--live] [--dry-run]`. Unrecognized tokens abort, same rationale as
 * the dev-manager scope parser: falling through to an unscoped run is the worst failure a
 * flag can have. `--live` is only meaningful for ship (shadow is the default); other stages
 * reject it so a mistyped invocation cannot silently arm anything.
 */
export function parseStageArgs(argumentsString) {
    const tokens = String(argumentsString || '').trim().split(/\s+/).filter(Boolean);
    const stage = tokens.shift();
    if (!STAGES.has(stage)) return { error: `unknown stage '${stage || ''}' — expected unblock | review | ship` };

    let prNumbers = null;
    let live = false;
    let dryRun = false;
    let extraRound = false;
    while (tokens.length > 0) {
        const t = tokens.shift();
        if (t === '--dry-run') { dryRun = true; continue; }
        if (t === '--live') {
            if (stage !== 'ship') return { error: '--live only applies to ship' };
            live = true;
            continue;
        }
        if (t === '--extra-round') {
            if (stage !== 'review') return { error: '--extra-round only applies to review' };
            extraRound = true;
            continue;
        }
        if (t === '--pr') {
            const val = tokens.shift();
            const parsed = (val || '').split(',').map((s) => Number.parseInt(s, 10));
            if (parsed.length === 0 || parsed.some((n) => !Number.isInteger(n) || n <= 0)) {
                return { error: `--pr expects a comma-separated list of PR numbers, got '${val || ''}'` };
            }
            prNumbers = [...new Set([...(prNumbers || []), ...parsed])].sort((a, b) => a - b);
            continue;
        }
        return { error: `unrecognized token '${t}'` };
    }
    if (extraRound && !prNumbers) return { error: '--extra-round lifts the round cap for named PRs only; pass --pr' };
    return { stage, prNumbers, live, dryRun, extraRound, error: null };
}

// ── wake ─────────────────────────────────────────────────────────────────────────

/**
 * Same philosophy as the dev-manager wake: a fallback heartbeat, not the primary signal.
 * `waiting` (CI running on an otherwise-eligible PR) polls faster than idle because a CI run
 * here finishes in ~15 minutes and the state change arrives with no notification.
 */
export function stageWake({ dryRun = false, scopeComplete = false, actionable = 0, waiting = 0 } = {}) {
    if (dryRun) return null;
    if (scopeComplete) return { stop: true };
    if (actionable > 0) return { delaySeconds: 1200 };
    if (waiting > 0) return { delaySeconds: 900 };
    return { delaySeconds: 3600 };
}

/** The issue a pipeline PR delivers, from its branch name. */
export function issueForPr(pr) {
    return branchIssueNumber((pr || {}).headRefName || '');
}
