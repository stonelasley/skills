#!/usr/bin/env node
// One tick's preflight + assess for a PR pipeline stage, performed in Node instead of
// hand-executed by the model — the same pattern as dev-manager-tick.mjs (#2525).
//
// Usage:
//   node <plugin>/lib/pr-pipeline-tick.mjs <unblock|review|ship> [--pr n,n] [--live] [--dry-run]
//
// Emits ONE decisions object on stdout. The stage-specific payloads:
//   unblock: { babysit: [{pr, reason, worktree, headRefName}], deferred: [pr...] }
//   review:  { review: [{pr, title, headRefOid, why}], waiting, skipped, deferred }
//   ship:    { candidate: {...}|null, blocked: [{pr, blockers}], performed: {...}|null }
//
// Ship is SHADOW by default: without --live it reports exactly what it would merge and the
// QA move it would make, and writes nothing. With --live the merge, the project-board move
// and the lane cleanup all happen INSIDE this script — those gates are mechanical, and the
// dev-manager history shows hand-executed gh writes are where the mistakes live. Judgement
// (review verdicts, babysit briefs, escalation wording) stays with the model.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
    PIPELINE_LABEL, needsAdoption,
    REVIEWED_OK_LABEL, NEEDS_WORK_LABEL, PROJECT_NUMBER, QA_STATUS, STATUS_FIELD, MAX_ACTIONS_PER_TICK,
    latestReviewMarker, reviewAssessment, shipAssessment, chooseShipCandidate,
    unblockReason, parseStageArgs, stageWake, issueForPr,
    needsWorkRounds, maxReviewRounds, activeClaim, latestEscalation, fixerModel,
} from './pr-pipeline.mjs';
import { worktreePaths } from './dev-manager-tick.mjs';
import * as rest from './gh-rest.mjs';

const STALLED_MARKER = '.dev-manager-stalled';

// ── shell helpers (argv arrays, never interpolated shell strings) ────────────────

function run(cmd, argv, { allowFail = false, input } = {}) {
    try {
        return { ok: true, out: execFileSync(cmd, argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, input, stdio: ['pipe', 'pipe', 'pipe'] }) };
    } catch (err) {
        if (!allowFail) throw err;
        return { ok: false, out: String((err && (err.stdout || err.message)) || '') };
    }
}
const git = (argv, opts) => run('git', argv, opts);
const gh = (argv, opts) => run('gh', argv, opts);

function ghJson(argv, fallback) {
    const r = gh(argv, { allowFail: true });
    if (!r.ok) return fallback;
    try { return JSON.parse(r.out); } catch { return fallback; }
}

function repoSlug() {
    return rest.repoSlug(gh);
}

// ── batched per-PR detail: unresolved threads + comment bodies + fresh head oid ──
// One aliased GraphQL query per 50 PRs instead of three REST calls per PR. Thread
// RESOLUTION state only exists in GraphQL — the REST pulls/<n>/comments list the old babysit
// step used counts every inline comment ever made, so an addressed-and-resolved thread kept
// re-triggering babysitting forever.

function fetchPrDetails(numbers, slug) {
    const details = {};
    const unique = [...new Set(numbers)].filter((n) => Number.isInteger(n));
    if (unique.length === 0 || !slug) return details;
    const [owner, name] = slug.split('/');
    for (let i = 0; i < unique.length; i += 50) {
        const chunk = unique.slice(i, i + 50);
        const fields = chunk.map((n) =>
            `p${n}: pullRequest(number: ${n}) { headRefOid reviewThreads(first: 100) { nodes { isResolved } } comments(last: 100) { nodes { body createdAt } } }`).join('\n');
        const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`;
        const payload = ghJson(['api', 'graphql', '-f', `query=${query}`, '-F', `owner=${owner}`, '-F', `name=${name}`], null);
        const repo = payload && payload.data && payload.data.repository;
        if (!repo) {
            // GraphQL refused (some environments block it): REST comments plus the cloud
            // ccr/review_threads route. The head oid comes from the REST PR read. If thread state
            // cannot be read either way it is null, which shipAssessment treats as a blocker.
            for (const n of chunk) {
                const conv = rest.pullConversation(gh, n);
                details[n] = {
                    headRefOid: null,
                    unresolvedThreadCount: conv.unresolvedThreadCount,
                    threadsUnknown: conv.unresolvedThreadCount === null,
                    comments: conv.comments,
                    commentBodies: conv.comments.map((c) => c.body),
                };
            }
            continue;
        }
        for (const n of chunk) {
            const node = repo[`p${n}`];
            if (!node) continue;
            const comments = (node.comments.nodes || []).map((c) => ({ body: (c && c.body) || '', createdAt: c && c.createdAt }));
            details[n] = {
                headRefOid: node.headRefOid,
                unresolvedThreadCount: (node.reviewThreads.nodes || []).filter((t) => t && !t.isResolved).length,
                comments,
                commentBodies: comments.map((c) => c.body),
            };
        }
    }
    return details;
}

// ── adoption (every stage) ───────────────────────────────────────────────────────
// Labels engine-opened PRs that missed their label, and assigns the delivered issue if the
// engine's Bootstrap missed that too. Runs before the labelled listing so an adopted PR is
// assessed in the same tick. Idempotent: an adopted PR carries the label and is skipped next time.

function adoptOrphans(slug, { dryRun, guards }) {
    const adopted = [];
    if (!slug) return adopted;
    const login = rest.authLogin(gh);
    if (!login) return adopted;
    const mine = rest.listPulls(gh, { state: 'open', author: login, limit: 100 });
    const orphans = mine.filter(needsAdoption);
    if (orphans.length === 0) return adopted;
    if (dryRun) {
        guards.push(`adopt: would label ${orphans.map((p) => `#${p.number}`).join(' ')} ${PIPELINE_LABEL}`);
        return adopted;
    }
    for (const pr of orphans) {
        // REST, not `gh pr edit`: the latter fails on this repo's Projects-classic GraphQL error.
        const labelled = gh(['api', '-X', 'POST', `repos/${slug}/issues/${pr.number}/labels`, '--input', '-'],
            { allowFail: true, input: JSON.stringify({ labels: [PIPELINE_LABEL] }) }).ok;
        const result = { pr: pr.number, labelled, issue: issueForPr(pr), issueAssigned: null };
        if (result.issue !== null && login) {
            const issue = ghJson(['api', `repos/${slug}/issues/${result.issue}`], null);
            if (issue && (issue.assignees || []).length === 0) {
                result.issueAssigned = gh(['api', '-X', 'POST', `repos/${slug}/issues/${result.issue}/assignees`, '--input', '-'],
                    { allowFail: true, input: JSON.stringify({ assignees: [login] }) }).ok;
            }
        }
        adopted.push(result);
        guards.push(`adopt: #${pr.number} ${labelled ? 'labelled' : 'LABEL FAILED'}`
            + (result.issueAssigned === null ? '' : `, issue #${result.issue} ${result.issueAssigned ? `assigned ${login}` : 'ASSIGN FAILED'}`));
    }
    return adopted;
}

// ── ship-stage writes (live mode only) ───────────────────────────────────────────

function moveIssueToQa(issueNumber, slug) {
    if (PROJECT_NUMBER == null) return { moved: false, reason: 'no board configured (board.number)' };
    const [owner, name] = slug.split('/');
    const itemQuery = 'query($owner:String!,$name:String!,$issue:Int!){repository(owner:$owner,name:$name){issue(number:$issue){projectItems(first:20){nodes{id project{id number}}}}}}';
    const payload = ghJson(['api', 'graphql', '-f', `query=${itemQuery}`,
        '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `issue=${issueNumber}`], null);
    // Projects v2 has no REST API, so where GraphQL is refused the board move cannot happen.
    if (!payload) return { moved: false, reason: 'GraphQL unavailable (Projects v2 has no REST API) — move the card by hand' };
    const nodes = (((((payload || {}).data || {}).repository || {}).issue || {}).projectItems || {}).nodes || [];
    const item = nodes.find((n) => n && n.project && n.project.number === PROJECT_NUMBER);
    if (!item) return { moved: false, reason: `issue #${issueNumber} is not on project ${PROJECT_NUMBER}` };

    const fieldQuery = `query($id:ID!){node(id:$id){... on ProjectV2{field(name:${JSON.stringify(STATUS_FIELD)}){... on ProjectV2SingleSelectField{id options{id name}}}}}}`;
    const fp = ghJson(['api', 'graphql', '-f', `query=${fieldQuery}`, '-F', `id=${item.project.id}`], null);
    const field = (((fp || {}).data || {}).node || {}).field;
    const option = ((field || {}).options || []).find((o) => o.name === QA_STATUS);
    if (!field || !option) return { moved: false, reason: `no '${QA_STATUS}' option on the ${STATUS_FIELD} field` };

    const mutation = 'mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$o}}){projectV2Item{id}}}';
    const r = gh(['api', 'graphql', '-f', `query=${mutation}`, '-F', `p=${item.project.id}`,
        '-F', `i=${item.id}`, '-F', `f=${field.id}`, '-F', `o=${option.id}`], { allowFail: true });
    return r.ok ? { moved: true } : { moved: false, reason: `mutation failed: ${r.out.slice(0, 200)}` };
}

function cleanupLane(headRefName, paths) {
    const result = { worktreeRemoved: false, branchDeleted: false, notes: [] };
    const path = paths.get(headRefName);
    if (path && existsSync(join(path, STALLED_MARKER))) {
        result.notes.push('worktree carries the stalled marker — left in place');
        return result;
    }
    if (path) {
        // No --force: a dirty worktree means something is mid-flight there; leave it and say so.
        const r = git(['worktree', 'remove', path], { allowFail: true });
        result.worktreeRemoved = r.ok;
        if (!r.ok) result.notes.push(`worktree remove failed: ${r.out.trim().slice(0, 120)}`);
    }
    if (!path || result.worktreeRemoved) {
        const b = git(['branch', '-D', headRefName], { allowFail: true });
        result.branchDeleted = b.ok;
    }
    return result;
}

// ── main ─────────────────────────────────────────────────────────────────────────

function main() {
    const parsed = parseStageArgs(process.argv.slice(2).join(' '));
    if (parsed.error) {
        return emit({ ok: false, error: parsed.error, report: `PR pipeline — ABORTED: ${parsed.error}` });
    }
    const { stage, prNumbers, live, dryRun, extraRound } = parsed;
    const guards = [];

    // `gh api user`, not `gh auth status`: the latter can call a working token invalid.
    if (!rest.authLogin(gh)) {
        return emit({ ok: false, error: 'gh cannot reach the API', report: 'PR pipeline — ABORTED: gh api user failed' });
    }
    const slug = repoSlug();

    if (stage === 'review') {
        const labels = [
            [REVIEWED_OK_LABEL, '0E8A16', 'Pipeline review passed at the marker sha — /pr-ship may merge'],
            [NEEDS_WORK_LABEL, 'D93F0B', 'Pipeline review found defects — /pr-unblock addresses them'],
        ];
        for (const [lname, color, description] of labels) {
            if (dryRun) guards.push(`labels: would ensure ${lname}`);
            else rest.ensureLabel(gh, lname, color, description);
        }
    }

    const adopted = adoptOrphans(slug, { dryRun, guards });

    // The label boundary: only PRs the pipeline owns. Human and copilot PRs are never listed.
    // REST: list, then the per-PR detail (mergeable, checks, review decision) the list omits.
    let prs = rest.listPulls(gh, { state: 'open', label: PIPELINE_LABEL, limit: 100 })
        .map((p) => rest.pullDetail(gh, p.number) || p);

    let scopeComplete = false;
    if (prNumbers) {
        const open = new Set(prs.map((p) => p.number));
        for (const n of prNumbers) {
            if (!open.has(n)) guards.push(`scope: #${n} is not an open dev-manager PR — dropped (merged, closed, or unlabelled)`);
        }
        prs = prs.filter((p) => prNumbers.includes(p.number));
        scopeComplete = prs.length === 0;
    }

    // Settle three-valued mergeability. UNKNOWN means "not computed yet"; the view request is
    // what prompts GitHub to compute it. Still-UNKNOWN PRs are left alone until next tick.
    const unknownMergeable = [];
    prs = prs.map((pr) => {
        if (pr.mergeable !== 'UNKNOWN') return pr;
        const rechecked = ghJson(['api', `repos/{owner}/{repo}/pulls/${pr.number}`], null);
        return rechecked ? { ...pr, mergeable: rest.mergeableFromRest(rechecked.mergeable) } : pr;
    });

    const details = fetchPrDetails(prs.map((p) => p.number), slug);
    const blindThreads = Object.entries(details).filter(([, d]) => d.threadsUnknown).map(([n]) => `#${n}`);
    if (blindThreads.length) guards.push(`threads: resolution unknown for ${blindThreads.join(' ')} (no GraphQL or ccr route) — shipping blocked`);
    const detailOf = (pr) => details[pr.number] ||
        { headRefOid: pr.headRefOid, unresolvedThreadCount: 0, comments: [], commentBodies: [] };
    // The GraphQL head oid is fresher than the list's; a push between the two reads would
    // otherwise bind a verdict to a head that no longer exists.
    prs = prs.map((pr) => ({ ...pr, headRefOid: detailOf(pr).headRefOid || pr.headRefOid }));

    const base = { ok: true, error: null, stage, dryRun, live, extraRound, scope: prNumbers, repo: slug, guards, unknownMergeable, adopted };

    if (stage === 'unblock') return emit(assessUnblock(base, prs, detailOf, scopeComplete));
    if (stage === 'review') return emit(assessReview(base, prs, detailOf, scopeComplete));
    return emit(assessShip(base, prs, detailOf, scopeComplete, { live, dryRun, slug }));
}

// ── unblock ──────────────────────────────────────────────────────────────────────

function assessUnblock(base, prs, detailOf, scopeComplete) {
    const porcelain = git(['worktree', 'list', '--porcelain'], { allowFail: true }).out;
    const paths = worktreePaths(porcelain);

    const needing = [];
    for (const pr of prs) {
        const d = detailOf(pr);
        const reason = unblockReason(pr, { unresolvedThreadCount: d.unresolvedThreadCount });
        if (reason === 'unknown-mergeable') { base.unknownMergeable.push(pr.number); continue; }
        if (!reason) continue;
        needing.push({ pr: pr.number, reason, headRefName: pr.headRefName, worktree: paths.get(pr.headRefName) || null,
            fixerModel: fixerModel(pr) });
    }
    const babysit = needing.slice(0, MAX_ACTIONS_PER_TICK);
    const deferred = needing.slice(MAX_ACTIONS_PER_TICK).map((b) => b.pr);
    const wake = stageWake({ dryRun: base.dryRun, scopeComplete, actionable: babysit.length });
    return { ...base, babysit, deferred, scopeComplete, wake, report: renderUnblock(base, prs, babysit, deferred) };
}

function renderUnblock(base, prs, babysit, deferred) {
    const L = header('PR Unblock', base);
    L.push(`PRs owned:  ${prs.length}${base.scope ? ' in scope' : ''}`);
    L.push(`Unblocking: ${babysit.length ? babysit.map((b) => `#${b.pr} (${b.reason}, ${b.fixerModel}: <outcome>)`).join(', ') : 'none'}`);
    if (deferred.length) L.push(`Deferred:   ${deferred.map((n) => `#${n}`).join(' ')} (cap ${MAX_ACTIONS_PER_TICK}/tick)`);
    return footer(L, base);
}

// ── review ───────────────────────────────────────────────────────────────────────

function assessReview(base, prs, detailOf, scopeComplete) {
    const candidates = [];
    const escalate = [];
    const waiting = [];
    const skipped = [];
    const now = Date.now();
    for (const pr of prs) {
        const d = detailOf(pr);
        const marker = latestReviewMarker(d.commentBodies);
        const rounds = needsWorkRounds(d.commentBodies);
        const a = reviewAssessment(pr, {
            unresolvedThreadCount: d.unresolvedThreadCount,
            marker,
            rounds,
            claim: activeClaim(d.comments, pr.headRefOid, now),
            escalation: latestEscalation(d.commentBodies),
            extraRound: base.extraRound,
        });
        if (a.action === 'review') {
            candidates.push({
                pr: pr.number, title: pr.title || '', headRefOid: pr.headRefOid, why: a.why,
                round: marker && marker.sha === pr.headRefOid ? rounds : rounds + 1,
                maxRounds: maxReviewRounds(pr),
                lastReviewedSha: marker ? marker.sha : null,
            });
        } else if (a.action === 'escalate') {
            escalate.push({ pr: pr.number, headRefOid: pr.headRefOid, rounds, why: a.why });
        } else if (a.action === 'wait') {
            waiting.push({ pr: pr.number, why: a.why });
        } else {
            skipped.push({ pr: pr.number, why: a.why });
        }
    }
    const review = candidates.slice(0, MAX_ACTIONS_PER_TICK);
    const deferred = candidates.slice(MAX_ACTIONS_PER_TICK).map((c) => c.pr);
    const wake = stageWake({ dryRun: base.dryRun, scopeComplete, actionable: review.length + escalate.length, waiting: waiting.length });
    return { ...base, review, escalate, waiting, skipped, deferred, scopeComplete, wake,
        report: renderReview(base, prs, review, escalate, waiting, skipped, deferred) };
}

function renderReview(base, prs, review, escalate, waiting, skipped, deferred) {
    const L = header('PR Review', base);
    L.push(`PRs owned:  ${prs.length}${base.scope ? ' in scope' : ''}`);
    L.push(`Reviewing:  ${review.length ? review.map((r) => `#${r.pr} (${r.why}, round ${r.round}/${r.maxRounds}: <verdict>)`).join(', ') : 'none'}`);
    if (escalate.length) L.push(`Escalate:   ${escalate.map((e) => `#${e.pr} (${e.why})`).join(', ')}`);
    if (waiting.length) L.push(`Waiting:    ${waiting.map((w) => `#${w.pr} (${w.why})`).join(', ')}`);
    if (skipped.length) L.push(`Skipped:    ${skipped.map((s) => `#${s.pr} (${s.why})`).join(', ')}`);
    if (deferred.length) L.push(`Deferred:   ${deferred.map((n) => `#${n}`).join(' ')} (cap ${MAX_ACTIONS_PER_TICK}/tick)`);
    return footer(L, base);
}

// ── ship ─────────────────────────────────────────────────────────────────────────

function assessShip(base, prs, detailOf, scopeComplete, { live, dryRun, slug }) {
    const assessed = prs.map((pr) => {
        const d = detailOf(pr);
        const marker = latestReviewMarker(d.commentBodies);
        const a = shipAssessment(pr, { unresolvedThreadCount: d.unresolvedThreadCount, marker });
        return { pr: pr.number, headRefName: pr.headRefName, title: pr.title || '',
            issue: issueForPr(pr), ok: a.ok, blockers: a.blockers };
    });
    const candidate = chooseShipCandidate(assessed);
    const blocked = assessed.filter((a) => !a.ok);

    let performed = null;
    if (candidate && live && !dryRun) {
        const porcelain = git(['worktree', 'list', '--porcelain'], { allowFail: true }).out;
        const paths = worktreePaths(porcelain);
        const merge = rest.squashMerge(gh, candidate.pr);
        performed = { pr: candidate.pr, merged: merge.ok };
        if (!merge.ok) {
            performed.mergeError = merge.out.trim().slice(0, 300);
        } else {
            performed.qa = candidate.issue === null
                ? { moved: false, reason: 'no issue number in the branch name' }
                : moveIssueToQa(candidate.issue, slug);
            performed.cleanup = cleanupLane(candidate.headRefName, paths);
        }
    }

    // After a live merge the remaining PRs' mergeability is stale; wake soon and re-derive.
    const wake = stageWake({
        dryRun,
        scopeComplete: scopeComplete && !candidate,
        actionable: candidate ? 1 : 0,
        waiting: blocked.length > 0 ? 1 : 0,
    });
    return { ...base, assessed, candidate, blocked, performed, scopeComplete, wake,
        report: renderShip(base, prs, candidate, blocked, performed) };
}

function renderShip(base, prs, candidate, blocked, performed) {
    const L = header(`PR Ship${base.live ? '' : ' (SHADOW — reporting only, use --live to merge)'}`, base);
    L.push(`PRs owned:  ${prs.length}${base.scope ? ' in scope' : ''}`);
    if (performed) {
        L.push(`Merged:     #${performed.pr}${performed.merged ? '' : ` FAILED: ${performed.mergeError}`}`);
        if (performed.merged) {
            const qa = performed.qa || {};
            L.push(`QA move:    ${qa.moved ? `issue moved to ${QA_STATUS}` : `NOT moved — ${qa.reason}`}`);
            const c = performed.cleanup || {};
            L.push(`Cleanup:    worktree ${c.worktreeRemoved ? 'removed' : 'kept'}, branch ${c.branchDeleted ? 'deleted' : 'kept'}${c.notes && c.notes.length ? ` (${c.notes.join('; ')})` : ''}`);
        }
    } else if (candidate) {
        L.push(`Would merge: #${candidate.pr} "${candidate.title}" → issue #${candidate.issue ?? '?'} to ${QA_STATUS}`);
    } else {
        L.push('Would merge: none eligible');
    }
    for (const b of blocked.slice(0, 6)) L.push(`Blocked:    #${b.pr} — ${b.blockers.join(', ')}`);
    if (blocked.length > 6) L.push(`Blocked:    +${blocked.length - 6} more`);
    return footer(L, base);
}

// ── shared rendering ─────────────────────────────────────────────────────────────

function header(title, base) {
    const L = [];
    L.push(`${title} — ${new Date().toISOString()}${base.dryRun ? ' (dry-run)' : ''}`);
    if (base.scope) L.push(`Scope:      PRs ${base.scope.map((n) => `#${n}`).join(' ')}`);
    return L;
}

function footer(L, base) {
    if (base.unknownMergeable.length) {
        L.push(`Unsettled:  ${base.unknownMergeable.map((n) => `#${n}`).join(' ')} (mergeable UNKNOWN, rechecking next tick)`);
    }
    if (base.guards.length) L.push(`Guards:     ${base.guards.join('; ')}`);
    return L.join('\n');
}

function emit(value) {
    process.stdout.write(JSON.stringify(value, null, 2) + '\n');
    if (value && value.ok === false) process.exitCode = 1;
    return value;
}

if (process.argv[1] && process.argv[1].endsWith('pr-pipeline-tick.mjs')) {
    main();
}
