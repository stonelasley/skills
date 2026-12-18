#!/usr/bin/env node
// One /dev-manager tick's preflight + assess, performed in Node instead of hand-executed by
// the model (#2525).
//
// Before this, `.claude/commands/dev-manager.md` was a 39KB prose program reloaded every tick,
// and the model ran ~12 `gh` calls by hand — including two `gh pr list --limit 200/500` and a
// `--json ...,body` fetch of up to 100 PR bodies straight into context. Roughly half that
// document was defensive prose about hand-execution mistakes (the `echo '<json>'` quoting trap,
// three-valued `mergeable`, branch-name normalization, which CLI fields belong at which of the
// three call sites). Each of those paragraphs was a post-mortem for an error a script cannot
// make, so they are gone rather than restated here.
//
// Usage:
//   node <plugin>/lib/dev-manager-tick.mjs [--dry-run] [--epic <n> | --issues a,b,c] [--title <regex> [--no-agent-ready]]
//
// Emits ONE decisions object on stdout:
//   {
//     ok, error,
//     scope, dryRun,
//     guards:      [ "<preflight note>", ... ],
//     skipDispatch: bool,
//     dispatch:    [ { issue, title, route, workflow, args } ],
//     stalled:     [ { issue, worktree, marked } ],
//     escalationsPending: [],        // the model owns these; see the command doc
//     report:      "<one-screen text>",
//     wake:        { stop } | { delaySeconds } | null
//   }
//
// Every read runs under `--dry-run`; every write is skipped, so the reported picture is real.
// Judgement stays with the model: gate answers and escalation wording are outside this
// script. PR shepherding (conflicts, review feedback, merging) is the pipeline's job now:
// see pr-pipeline-tick.mjs and /pr-unblock, /pr-review, /pr-ship.

import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
    selectCandidates,
    routeFor,
    modeFor,
    workflowFor,
    assignedIssues,
    parseScopeArgs,
    filterByTitle,
    collectEpicChildren,
    filterPrsToScope,
    ungroomedInScope,
    isScopeComplete,
    blockedInScope,
    branchIssueNumber,
    branchPrefix,
    normalizeBranchUnion,
    deriveInFlight,
    dispatchSlots,
    chooseWake,
} from './dev-manager-select.mjs';
import { CONFIG } from './config.mjs';

const BASE = CONFIG.defaultBranch;

function engineConfig() {
    const { source, ...rest } = CONFIG;
    return rest;
}
const L_ = CONFIG.labels;

const DISK_FLOOR_GB = 20;
const STALL_MINUTES = 90;
const STALLED_MARKER = '.dev-manager-stalled';
// The report must stay one screen; this repo can hold 19 assigned issues at once.
const MAX_NAMED_ON_A_LINE = 6;

// ── shell helpers ────────────────────────────────────────────────────────────────
// Arguments are passed as an argv array, never interpolated into a shell string, so an issue
// title containing an apostrophe or a markdown epic body cannot break anything. That class of
// bug is why the old doc insisted on temp files and `jq --rawfile`.

function run(cmd, argv, { allowFail = false } = {}) {
    try {
        return { ok: true, out: execFileSync(cmd, argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }) };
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
    try {
        return JSON.parse(r.out);
    } catch {
        return fallback;
    }
}

// ── preflight ────────────────────────────────────────────────────────────────────

const PRIORITY_COLORS = ['B60205', 'FBCA04', '0E8A16', 'C5DEF5'];
const LABELS = [
    ...L_.priorities.map((name, i) => [name, PRIORITY_COLORS[Math.min(i, 3)],
        i === 0 ? 'Highest priority — dev-manager picks these first' : `Priority tier ${i + 1}`]),
    [L_.ready, '0E8A16', 'Groomed: an agent can run this unattended'],
    [L_.pipeline, '5319E7', 'PR opened and maintained by /dev-manager'],
];

function preflight({ dryRun }) {
    const guards = [];
    let skipDispatch = false;

    if (!gh(['auth', 'status'], { allowFail: true }).ok) {
        return { guards: ['gh auth status failed — stopping the tick'], skipDispatch: true, fatal: true };
    }

    if (dryRun) {
        guards.push(`labels: would ensure ${LABELS.map((l) => l[0]).join(', ')}`);
    } else {
        for (const [name, color, description] of LABELS) {
            gh(['label', 'create', name, '--color', color, '--description', description], { allowFail: true });
        }
    }

    // Base-branch freshness. `git merge --ff-only origin/<base>` merges into whatever branch THIS
    // worktree has checked out, so which of the three cases applies has to be established first.
    const porcelain = git(['worktree', 'list', '--porcelain'], { allowFail: true }).out;
    const currentBranch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }).out.trim();
    const masterCheckedOutSomewhere = new RegExp(`^branch\\s+refs/heads/${BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(porcelain);

    if (currentBranch === BASE) {
        git(['fetch', 'origin', BASE], { allowFail: true });
        if (dryRun) {
            guards.push(`${BASE}: would fast-forward this worktree`);
        } else if (!git(['merge', '--ff-only', `origin/${BASE}`], { allowFail: true }).ok) {
            guards.push(`${BASE}: fast-forward failed — dispatch skipped`);
            skipDispatch = true;
        }
    } else if (!masterCheckedOutSomewhere) {
        // Updates the local ref without checking it out, and fails safely if not a fast-forward.
        if (dryRun) {
            guards.push(`${BASE}: would fetch origin ${BASE}:${BASE}`);
        } else if (!git(['fetch', 'origin', `${BASE}:${BASE}`], { allowFail: true }).ok) {
            guards.push(`${BASE}: non-fast-forward on ${BASE}:${BASE} — dispatch skipped`);
            skipDispatch = true;
        }
    } else {
        guards.push(`${BASE}: checked out in another worktree — not updated, dispatch skipped`);
        skipDispatch = true;
    }

    // Worktree hygiene. A worktree is a removal candidate only when its branch is merged or its
    // PR is closed; both are decided in assess(), so preflight only reports what it sees here.
    // Never a `locked` worktree, never one carrying the stalled marker, never the primary.
    const disk = freeGb();
    if (disk !== null && disk < DISK_FLOOR_GB) {
        guards.push(`disk: ${disk.toFixed(1)} GB free, below the ${DISK_FLOOR_GB} GB floor — dispatch skipped`);
        skipDispatch = true;
    }

    return { guards, skipDispatch, fatal: false, porcelain };
}

function freeGb() {
    const r = run('df', ['-k', '.'], { allowFail: true });
    if (!r.ok) return null;
    const line = r.out.trim().split(/\r?\n/).pop() || '';
    const cols = line.trim().split(/\s+/);
    const availableKb = Number.parseInt(cols[3], 10);
    return Number.isFinite(availableKb) ? availableKb / (1024 * 1024) : null;
}

// ── worktrees on disk ────────────────────────────────────────────────────────────

/** `{ branch -> worktree path }` from `git worktree list --porcelain`. */
function worktreePaths(porcelain) {
    const map = new Map();
    let path = null;
    for (const line of String(porcelain).split(/\r?\n/)) {
        const p = /^worktree\s+(.+)$/.exec(line);
        if (p) { path = p[1].trim(); continue; }
        const b = /^branch\s+(\S+)\s*$/.exec(line);
        if (b && path) map.set(b[1].replace(/^refs\/heads\//, ''), path);
    }
    return map;
}

function isStalled(worktreePath) {
    return !!worktreePath && existsSync(join(worktreePath, STALLED_MARKER));
}

/**
 * Minutes since the newest source change under a worktree — the lane's "state change" clock.
 *
 * Build output is skipped: `bin/`, `obj/` and `node_modules/` churn on their own and would
 * make a wedged lane look busy. Depth is bounded because a full checkout is large and this
 * runs per lane, every tick.
 */
function minutesSinceChange(worktreePath, now, depth = 0) {
    if (!worktreePath || !existsSync(worktreePath)) return null;
    let newest = 0;
    const walk = (dir, level) => {
        if (level > 3) return;
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            if (e.name === 'bin' || e.name === 'obj' || e.name === 'node_modules' || e.name === '.git') continue;
            const full = join(dir, e.name);
            try {
                const st = statSync(full);
                if (st.mtimeMs > newest) newest = st.mtimeMs;
                if (e.isDirectory()) walk(full, level + 1);
            } catch {
                /* a file can vanish mid-walk; it is not the newest one if it is gone */
            }
        }
    };
    walk(worktreePath, depth);
    if (!newest) return null;
    // Both sides are epoch milliseconds, so this is timezone-free — comparing a local-time
    // clock against a UTC one is what previously made live lanes read as hours dead.
    return (now - newest) / 60000;
}

// ── assess ───────────────────────────────────────────────────────────────────────

function repoSlug() {
    const r = gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { allowFail: true });
    return r.ok ? r.out.trim() : '';
}

/**
 * `{ number -> 'open' | 'closed' | 'unknown' }` for many issues in one round trip.
 *
 * This checkout carries ~300 local branches, so the obvious `gh api .../issues/<n>` per branch
 * is ~300 sequential network calls and minutes of wall-clock — for a tick whose whole point is
 * to be cheap. One aliased GraphQL query per 100 numbers instead.
 *
 * A number that does not exist comes back as a null alias alongside a GraphQL error; `data` is
 * still populated for the rest, so the errors are ignored deliberately and the missing entries
 * fall through to 'unknown'.
 */
function fetchIssueStates(numbers, slug) {
    const states = {};
    const unique = [...new Set(numbers)].filter((n) => Number.isInteger(n));
    if (unique.length === 0 || !slug) return states;
    const [owner, name] = slug.split('/');

    for (let i = 0; i < unique.length; i += 100) {
        const chunk = unique.slice(i, i + 100);
        const fields = chunk.map((n) => `i${n}: issue(number: ${n}) { state }`).join('\n');
        const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`;
        const r = gh(['api', 'graphql', '-f', `query=${query}`, '-F', `owner=${owner}`, '-F', `name=${name}`],
            { allowFail: true });
        let payload = null;
        try {
            payload = JSON.parse(r.out);
        } catch {
            continue;
        }
        const repo = payload && payload.data && payload.data.repository;
        if (!repo) continue;
        for (const n of chunk) {
            const node = repo[`i${n}`];
            states[n] = node && node.state ? String(node.state).toLowerCase() : 'unknown';
        }
    }
    return states;
}

function fetchScopedIssue(number) {
    const raw = ghJson(['api', `repos/{owner}/{repo}/issues/${number}`], null);
    if (!raw) return { number, missing: true };
    // GitHub shares one number space between issues and PRs; a payload carrying `pull_request`
    // is a PR. Left in scope.issueNumbers it would make isScopeComplete permanently unreachable
    // and the loop would poll a number that can never be delivered.
    if (raw.pull_request) return { number, isPr: true };
    return {
        number: raw.number,
        title: raw.title || '',
        state: raw.state,
        labels: (raw.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
        assignees: raw.assignees || [],
        blockedBy: ((raw.issue_dependencies_summary || {}).blocked_by) || 0,
    };
}

function discoverEpicChildren(epic) {
    const subIssues = ghJson(['api', `repos/{owner}/{repo}/issues/${epic}/sub_issues`], []);
    const bodyJson = ghJson(['issue', 'view', String(epic), '--json', 'body'], { body: '' });
    // Both sources are required: #2412 links 8 children natively with no task list, while #2371
    // and #2062 return [] from sub_issues and link children only through body task lists.
    return collectEpicChildren({ epicNumber: epic, subIssues, body: (bodyJson && bodyJson.body) || '' });
}

function main() {
    const argv = process.argv.slice(2);
    const scopeParse = parseScopeArgs(argv.join(' '));
    if (scopeParse.error) {
        // An unrecognized token aborts. Falling through to an unscoped run would dispatch the
        // entire backlog, which is the worst failure this flag has.
        return emit({ ok: false, error: scopeParse.error, report: `Dev Manager — ABORTED: ${scopeParse.error}` });
    }

    const dryRun = scopeParse.dryRun;
    const now = Date.now();
    const slug = repoSlug();
    const pre = preflight({ dryRun });
    if (pre.fatal) {
        return emit({ ok: false, error: pre.guards[0], guards: pre.guards, dryRun, report: `Dev Manager — ABORTED: ${pre.guards[0]}` });
    }

    let scope = scopeParse.kind ? { ...scopeParse } : null;
    const guards = [...pre.guards];
    let skipDispatch = pre.skipDispatch;

    // ── scope resolution ─────────────────────────────────────────────────────────
    let scopedIssues = [];
    let blockedIssueNumbers = [];
    const issueStates = {};

    if (scope && scope.kind === 'epic') {
        const children = discoverEpicChildren(scope.epic);
        if (children.length === 0) {
            const msg = `--epic ${scope.epic}: no children discovered`;
            return emit({ ok: false, error: msg, dryRun, guards, report: `Dev Manager — ABORTED: ${msg}` });
        }
        scope = { ...scope, issueNumbers: children };
    }

    if (scope) {
        const kept = [];
        for (const n of scope.issueNumbers) {
            const issue = fetchScopedIssue(n);
            if (issue.missing) { guards.push(`scope: #${n} does not exist — dropped`); continue; }
            if (issue.isPr) { guards.push(`scope: #${n} is a pull request, not an issue — dropped`); continue; }
            kept.push(issue.number);
            scopedIssues.push(issue);
            issueStates[issue.number] = issue.state;
            if (issue.blockedBy > 0) blockedIssueNumbers.push(issue.number);
        }
        scope = { ...scope, issueNumbers: kept };
    }

    const title = scopeParse.title;
    const requireReady = !scopeParse.noAgentReady;
    if (scope && title) {
        scopedIssues = filterByTitle(scopedIssues, title, { requireReady });
        if (scopedIssues.length === 0) {
            // An empty scope never completes, so the loop would poll forever.
            const msg = `--title ${title}: matched none of the scoped issues${requireReady ? ' carrying ' + L_.ready : ''}`;
            return emit({ ok: false, error: msg, dryRun, guards, report: `Dev Manager — ABORTED: ${msg}` });
        }
        const matched = new Set(scopedIssues.map((i) => i.number));
        scope = { ...scope, issueNumbers: scope.issueNumbers.filter((n) => matched.has(n)) };
        blockedIssueNumbers = blockedIssueNumbers.filter((n) => matched.has(n));
    }

    // ── issues ───────────────────────────────────────────────────────────────────
    // Unscoped: the label query IS the grooming gate, unless --no-agent-ready (title-gated) drops
    // it. Scoped: scope bypasses the label, except where --title reinstates it above.
    const labelArgs = requireReady ? ['--label', L_.ready] : [];
    const issues = scope
        ? scopedIssues
        : filterByTitle(ghJson(['issue', 'list', '--state', 'open', ...labelArgs, '--limit', '500',
            '--json', 'number,title,labels,assignees'], [])
            .map((i) => ({ ...i, labels: (i.labels || []).map((l) => (typeof l === 'string' ? l : l.name)) })), title);

    // ── PRs ──────────────────────────────────────────────────────────────────────
    const openPrs = ghJson(['pr', 'list', '--state', 'open', '--limit', '200',
        '--json', 'number,headRefName'], []);
    const mergedPrs = ghJson(['pr', 'list', '--state', 'merged', '--limit', '500',
        '--json', 'number,headRefName'], []);
    const numbersOf = (prs) => prs.map((p) => branchIssueNumber(p.headRefName)).filter((n) => n !== null);
    const openPrIssueNumbers = numbersOf(openPrs);
    const mergedPrIssueNumbers = numbersOf(mergedPrs);

    // ── the one branch union ─────────────────────────────────────────────────────
    const porcelain = pre.porcelain || git(['worktree', 'list', '--porcelain'], { allowFail: true }).out;
    const branchList = git(['branch', '--list'], { allowFail: true }).out;
    const branches = normalizeBranchUnion({ worktreePorcelain: porcelain, branchList });
    const paths = worktreePaths(porcelain);

    // States for every branch-bearing issue, so the in-flight count covers ANY open issue with a
    // branch, not only this tick's candidates. Branches whose issue already has a PR are skipped
    // first: they cannot be in flight whatever their state, and this checkout carries ~300
    // branches, most of them long-merged.
    const withPr = new Set([...openPrIssueNumbers, ...mergedPrIssueNumbers]);
    const branchNumbersNeedingState = branches
        .map(branchIssueNumber)
        .filter((n) => n !== null && !withPr.has(n) && issueStates[n] === undefined);
    Object.assign(issueStates, fetchIssueStates(branchNumbersNeedingState, slug));

    const stalledBranchNumbers = branches
        .filter((b) => isStalled(paths.get(b)))
        .map(branchIssueNumber)
        .filter((n) => n !== null);

    const inFlight = deriveInFlight({
        branches, issueStates, openPrIssueNumbers, mergedPrIssueNumbers, stalledBranchNumbers,
    });

    // ── selection ────────────────────────────────────────────────────────────────
    const selected = selectCandidates({
        issues, openPrIssueNumbers, mergedPrIssueNumbers,
        worktreeBranches: branches, scope, blockedIssueNumbers,
    });

    const slots = dispatchSlots({ inFlightCount: inFlight.length, skipDispatch });
    const dispatch = [];
    const skippedCandidates = [];
    for (const candidate of selected) {
        if (dispatch.length >= slots) break;
        // Authoritative per-candidate guard. The bulk lists above are a coarse pre-filter and
        // truncate on a repo with many merged PRs; this is what actually decides.
        const existing = ghJson(['pr', 'list', '--state', 'all', '--limit', '20',
            '--search', `head:${branchPrefix(candidate.number)}`, '--json', 'number,state,headRefName'], []);
        if (existing.length > 0) {
            skippedCandidates.push({ issue: candidate.number, reason: `PR #${existing[0].number} already exists` });
            continue;
        }
        const route = routeFor(candidate);
        dispatch.push({
            issue: candidate.number,
            title: candidate.title || '',
            route,
            // `route` names the launcher command and is for the report only. `workflow` and
            // `args` are what Workflow is called with -- `mode` is required by the engine and
            // has no default, so omitting it fails the launch outright.
            workflow: workflowFor(candidate),
            args: {
                issue: candidate.number,
                title: candidate.title || '',
                mode: modeFor(candidate),
                models: CONFIG.dispatch.models,
                // The core engine cannot read files; it gets the repo config here.
                config: engineConfig(),
            },
        });
    }

    // ── owned open PRs (report only) ─────────────────────────────────────────────
    // Shepherding these belongs to the pipeline now: /pr-unblock, /pr-review, /pr-ship each
    // derive their own picture. This tick only counts them so the report can say where the
    // delivered work went, without the per-PR comment fetches the babysit step used to make.
    const ownedPrs = ghJson(['pr', 'list', '--state', 'open', '--label', L_.pipeline, '--limit', '100',
        '--json', 'number,headRefName'], []);
    const { inScope: scopedPrs, outOfScope: outOfScopePrs } = filterPrsToScope(ownedPrs, scope);

    // ── watchdog ─────────────────────────────────────────────────────────────────
    const stalled = [];
    for (const n of inFlight) {
        // Only scoped lanes may be declared stalled under a scope flag.
        if (scope && !(scope.issueNumbers || []).includes(n)) continue;
        const branch = branches.find((b) => branchIssueNumber(b) === n);
        const path = paths.get(branch);
        const idle = minutesSinceChange(path, now);
        if (idle === null || idle < STALL_MINUTES) continue;
        let marked = false;
        if (!dryRun && path) {
            writeFileSync(join(path, STALLED_MARKER),
                `${new Date(now).toISOString()}\nidle-minutes: ${Math.round(idle)}\n`, 'utf8');
            marked = true;
        }
        stalled.push({ issue: n, worktree: path || null, idleMinutes: Math.round(idle), marked });
    }

    // ── completion + wake ────────────────────────────────────────────────────────
    const scopeComplete = isScopeComplete({
        scope, issueStates, mergedPrIssueNumbers,
        openPrIssueNumbers,
        inFlightIssueNumbers: inFlight,
    });
    const pendingWork = inFlight.length > 0 || selected.length > 0;
    const wake = chooseWake({ dryRun, scopeComplete, pendingWork });

    const assigned = assignedIssues(issues).map((i) => ({
        number: i.number,
        logins: (i.assignees || []).map((a) => (typeof a === 'string' ? a : a.login)).filter(Boolean),
    }));
    const ungroomed = ungroomedInScope(selected, scope).map((i) => i.number);
    const blocked = blockedInScope(blockedIssueNumbers, scope);

    return emit({
        ok: true, error: null, dryRun, scope, repo: slug,
        guards, skipDispatch,
        dispatch, skippedCandidates, stalled,
        escalationsPending: [],
        inFlight, assigned, ungroomed, blocked,
        ownedOpenPrCount: scopedPrs.length,
        outOfScopePrCount: outOfScopePrs.length,
        scopeComplete, wake,
        report: renderReport({
            now, dryRun, scope, title, noAgentReady: !requireReady, issues, selected, assigned, dispatch, skippedCandidates,
            inFlight, stalled, guards, ungroomed, blocked,
            issueStates, mergedPrIssueNumbers,
            ownedOpenPrCount: scopedPrs.length, outOfScopePrCount: outOfScopePrs.length,
        }),
    });
}

// ── report ───────────────────────────────────────────────────────────────────────
// One screen. Lines only the model can fill after acting -- Dispatched outcomes, PRs opened,
// escalations -- are emitted as placeholders for it to complete.

function nameSome(parts) {
    if (parts.length <= MAX_NAMED_ON_A_LINE) return parts.join(' ');
    return `${parts.slice(0, MAX_NAMED_ON_A_LINE).join(' ')} +${parts.length - MAX_NAMED_ON_A_LINE} more`;
}

function renderReport(s) {
    const L = [];
    L.push(`Dev Manager — ${new Date(s.now).toISOString()}${s.dryRun ? ' (dry-run)' : ''}`);

    if (s.scope) {
        L.push(s.scope.kind === 'epic'
            ? `Scope:      epic #${s.scope.epic} — ${s.scope.issueNumbers.length} children`
            : `Scope:      issues ${s.scope.issueNumbers.map((n) => `#${n}`).join(' ')}`);
        L.push(`Candidates: ${s.scope.issueNumbers.length} in scope, ${s.selected.length} eligible`);
    } else {
        L.push(`Candidates: ${s.issues.length} ${s.noAgentReady ? 'open' : L_.ready}${s.title ? ' matching title' : ''}, ${s.selected.length} eligible`);
    }
    if (s.title) L.push(`Title:      /${s.title}/i${s.noAgentReady ? ` (${L_.ready} not required)` : ''}`);
    if (s.title && s.dryRun) {
        const eligible = new Set(s.selected.map((i) => i.number));
        L.push(`Matches:    ${s.issues.length} (* = eligible)`);
        for (const i of s.issues) L.push(`  ${eligible.has(i.number) ? '*' : ' '} #${i.number} ${i.title}`);
    }

    // Printed even at zero: a silent omission reads as "nothing was available", which is the
    // wrong conclusion when two p0s are sitting assigned. Truncated because this repo routinely
    // holds ~19 at once, which would take the report off one screen on its own.
    L.push(`Assigned:   ${s.assigned.length} held back` +
        (s.assigned.length ? `  ${nameSome(s.assigned.map((a) => `#${a.number} @${a.logins.join(',@')}`))}` : ''));

    L.push(`Dispatched: ${s.dispatch.length ? s.dispatch.map((d) => `#${d.issue} (${d.route})`).join(', ') : 'none'}` +
        (s.skippedCandidates.length
            ? `  [skipped: ${s.skippedCandidates.map((c) => `#${c.issue} ${c.reason}`).join('; ')}]`
            : ''));
    L.push(`In flight:  ${s.inFlight.length ? nameSome(s.inFlight.map((n) => `#${n}`)) : 'none'}`);
    L.push('PRs opened: <fill from Workflow results>');

    // Open PRs are the pipeline's work now, not this command's; the count says where the
    // delivered work went so a quiet dispatch line does not read as "nothing is happening".
    const prParts = [`${s.ownedOpenPrCount} owned open`];
    if (s.ownedOpenPrCount) prParts.push('→ /pr-unblock · /pr-review · /pr-ship');
    if (s.outOfScopePrCount) prParts.push(`(${s.outOfScopePrCount} out of scope, untouched)`);
    L.push(`PRs open:   ${prParts.join(' ')}`);
    L.push('Escalations: <fill from needs-input results>');

    const guardParts = [...s.guards];
    for (const st of s.stalled) {
        guardParts.push(`#${st.issue} stalled ${st.idleMinutes}m — ${st.marked ? 'marker written' : 'marker NOT written (dry-run)'}`);
    }
    L.push(`Guards:     ${guardParts.length ? guardParts.join('; ') : 'none'}`);

    if (s.ungroomed.length) L.push(`Ungroomed:  ${s.ungroomed.map((n) => `#${n}`).join(' ')} (eligible without ${L_.ready})`);
    if (s.blocked.length) L.push(`Blocked:    ${s.blocked.map((n) => `#${n}`).join(' ')} (open blocker)`);

    return L.join('\n');
}

function emit(value) {
    process.stdout.write(JSON.stringify(value, null, 2) + '\n');
    if (value && value.ok === false) process.exitCode = 1;
    return value;
}

export { renderReport, worktreePaths, minutesSinceChange, freeGb };

// Only run the tick when invoked directly, so the test suite can import the pure pieces.
if (process.argv[1] && process.argv[1].endsWith('dev-manager-tick.mjs')) {
    main();
}
