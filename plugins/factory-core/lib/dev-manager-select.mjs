// Pure selection and ordering for /dev-manager. Deterministic: no Date, no Math.random,
// no I/O beyond the config read at import. The command shells out to dev-manager-cli.mjs.

import { CONFIG, routeForLabels } from './config.mjs';

const TIERS = CONFIG.labels.priorities;
const READY = CONFIG.labels.ready;

/** Tier index: 0..2 for an explicit priority label, 3 for unlabelled. */
function tierOf(issue) {
    const labels = issue.labels || [];
    for (let i = 0; i < TIERS.length; i++) {
        if (labels.includes(TIERS[i])) return i;
    }
    return TIERS.length;
}

/** Branch prefix for an issue: the number zero-padded to `branchIssuePad` digits. */
export function branchPrefix(number) {
    return String(number).padStart(CONFIG.branchIssuePad || 0, '0');
}

/**
 * Issue number encoded in a branch name, or null when the branch encodes none.
 *
 * Accepts every form the repo actually produces:
 *   `refs/heads/02116-slug` (raw `git worktree list --porcelain` output),
 *   `worktree-2116-slug`    (the prefix the autopilot engines create),
 *   `02116-slug`            (zero-padded, per CLAUDE.md),
 *   `2116-slug`             (unpadded, as hand-made branches often are).
 *
 * Returns an INTEGER so callers compare against `issue.number` directly. Integer
 * comparison removes the zero-padding dependency and avoids the adjacency collision
 * a string prefix match suffers (branch for 21160 must not match issue 2116).
 */
export function branchIssueNumber(branch) {
    let name = String(branch == null ? '' : branch).trim();
    if (name.startsWith('refs/heads/')) name = name.slice('refs/heads/'.length);
    if (name.startsWith('worktree-')) name = name.slice('worktree-'.length);
    const m = /^(\d+)-/.exec(name);
    return m ? Number.parseInt(m[1], 10) : null;
}

/** Sort by priority tier, then oldest-first by issue number. Returns a new array. */
export function orderByPriority(issues) {
    return [...(issues || [])].sort((a, b) => {
        const t = tierOf(a) - tierOf(b);
        return t !== 0 ? t : a.number - b.number;
    });
}

/** How a human would launch the issue — a report label, not a workflow name. */
export function routeFor(issue) {
    return routeForLabels(CONFIG, issue.labels).launcher;
}

/** Default Workflow name (`dispatch.workflow`). Launcher commands are not workflow names. */
export const ENGINE_WORKFLOW = CONFIG.dispatch.workflow;

/** Workflow an issue runs on: its first matching `dispatch.routes` entry, else the default. */
export function workflowFor(issue) {
    return routeForLabels(CONFIG, issue.labels).workflow;
}

/** The `mode` arg the workflow is launched with. */
export function modeFor(issue) {
    return routeForLabels(CONFIG, issue.labels).mode;
}

/**
 * True when someone has claimed the issue.
 *
 * Only the length of `assignees` is read, so either shape `gh` can produce works:
 * the raw `[{login, id, name}]` objects or a flattened `['login']` array.
 */
export function hasAssignee(issue) {
    const assignees = issue && issue.assignees;
    return Array.isArray(assignees) && assignees.length > 0;
}

/**
 * Eligible issues, ordered. Excludes anything already claimed, already in flight, or
 * already delivered.
 *
 * An issue with any assignee is excluded: an assignee is a human's claim on the work,
 * and the manager must not race someone who is already on it.
 *
 * `worktreeBranches` accepts raw `git worktree list --porcelain` values
 * (`refs/heads/<name>`) and `git branch --list` names alike — each is reduced to an
 * issue number via `branchIssueNumber` and compared numerically against `issue.number`.
 *
 * `scope` (from `parseScopeArgs`, with `issueNumbers` filled by `collectEpicChildren`
 * for epic scope) is optional; when omitted or `null` selection runs unscoped exactly
 * as before. When present, candidates are narrowed to `scope.issueNumbers`, the epic
 * issue itself is never a candidate, and closed issues are dropped.
 *
 * `blockedIssueNumbers` only narrows a scoped tick — it names issues held back by an
 * open blocking dependency (e.g. #2062's "Foundation must land first"). It is ignored
 * on the unscoped path: dependency-aware ordering on the full backlog is out of scope
 * for this change.
 *
 * @param {{issues: object[], openPrIssueNumbers: number[], mergedPrIssueNumbers: number[], worktreeBranches: string[], scope?: {kind: string, epic: number|null, issueNumbers: number[]}|null, blockedIssueNumbers?: number[]}} input
 */
export function selectCandidates({
    issues,
    openPrIssueNumbers,
    mergedPrIssueNumbers,
    worktreeBranches,
    scope = null,
    blockedIssueNumbers = [],
}) {
    const open = new Set(openPrIssueNumbers || []);
    const merged = new Set(mergedPrIssueNumbers || []);
    const branchNumbers = new Set(
        (worktreeBranches || []).map(branchIssueNumber).filter((n) => n !== null)
    );
    // Both scope-only. `blockedIssueNumbers` never narrows an unscoped tick: dependency-aware
    // ordering on the full backlog is out of scope for this change.
    const inScope = scope ? new Set(scope.issueNumbers || []) : null;
    const blocked = new Set(scope ? blockedIssueNumbers || [] : []);

    const eligible = (issues || []).filter((i) => {
        if (inScope !== null) {
            if (!inScope.has(i.number)) return false;
            if (scope.epic != null && i.number === scope.epic) return false;
            if (blocked.has(i.number)) return false;
            if (i.state === 'closed') return false;
        }
        if (hasAssignee(i)) return false;
        if (open.has(i.number) || merged.has(i.number)) return false;
        return !branchNumbers.has(i.number);
    });

    return orderByPriority(eligible);
}

/** Issues excluded solely because someone has claimed them — reported, not dispatched. */
export function assignedIssues(issues) {
    return (issues || []).filter(hasAssignee);
}

/** One issue number from a token, accepting a leading `#`. Null when it is not one. */
function parseIssueToken(token) {
    const m = /^#?(\d+)$/.exec(String(token == null ? '' : token).trim());
    if (!m) return null;
    const n = Number.parseInt(m[1], 10);
    return n > 0 ? n : null;
}

function dedupeSorted(numbers) {
    return [...new Set(numbers)].sort((a, b) => a - b);
}

/**
 * Parse `$ARGUMENTS` into a scope.
 *
 * `kind: null` is the unscoped tick — today's behavior. For `kind: 'epic'` the
 * `issueNumbers` array is EMPTY: parsing only records which epic was named, and
 * `collectEpicChildren` fills the array after the command fetches the epic.
 *
 * An unrecognized token is an error rather than something to ignore. A typo like
 * `--epics 1234` must abort the tick, not silently dispatch the entire backlog.
 */
export function parseScopeArgs(argumentsString) {
    const unscoped = { kind: null, epic: null, issueNumbers: [], dryRun: false, title: null, noAgentReady: false, error: null };
    const fail = (error) => ({ ...unscoped, error });

    // `--title` is lifted out before tokenizing: a regex may hold `,` `=` or quoted spaces.
    const titleParse = extractTitleArg(String(argumentsString == null ? '' : argumentsString));
    if (titleParse.error) return fail(titleParse.error);
    const title = titleParse.title;

    // Commas separate issue numbers and `=` binds a flag to its value, so both become
    // whitespace and `--issues=1,2` tokenizes exactly like `--issues 1 2`.
    const tokens = titleParse.rest
        .replace(/[,=]/g, ' ')
        .trim()
        .split(/\s+/)
        .filter((t) => t.length > 0);

    const numbers = [];
    let epicSeen = false;
    let issuesSeen = false;
    let epicValue = null;
    let dryRun = false;
    let noAgentReady = false;

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token === '--dry-run') {
            dryRun = true;
        } else if (token === '--no-agent-ready') {
            noAgentReady = true;
        } else if (token === '--epic') {
            epicSeen = true;
            const value = tokens[i + 1];
            if (value === undefined || value.startsWith('--')) return fail('--epic requires an issue number');
            const parsed = parseIssueToken(value);
            if (parsed === null) return fail(`--epic: not an issue number: ${value}`);
            epicValue = parsed;
            i += 1;
        } else if (token === '--issues') {
            issuesSeen = true;
            let consumed = 0;
            while (i + 1 < tokens.length && !tokens[i + 1].startsWith('--')) {
                const value = tokens[i + 1];
                const parsed = parseIssueToken(value);
                if (parsed === null) return fail(`--issues: not an issue number: ${value}`);
                numbers.push(parsed);
                consumed += 1;
                i += 1;
            }
            if (consumed === 0) return fail('--issues requires at least one issue number');
        } else {
            return fail(`unrecognized argument: ${token}`);
        }
    }

    if (epicSeen && issuesSeen) return fail('--epic and --issues cannot be combined');
    // Without a title, an unscoped --no-agent-ready would dispatch the whole ungroomed backlog.
    if (noAgentReady && !title) return fail('--no-agent-ready requires --title');
    const common = { dryRun, title, noAgentReady, error: null };
    if (epicSeen) return { kind: 'epic', epic: epicValue, issueNumbers: [], ...common };
    if (issuesSeen) return { kind: 'issues', epic: null, issueNumbers: dedupeSorted(numbers), ...common };
    return { ...unscoped, ...common };
}

const TITLE_ARG = /(^|\s)--title(?:=|\s+|$)('([^']*)'|"([^"]*)"|[^\s'"]\S*)?/;

/** Pull `--title <regex>` (bare, '…' or "…") out of the raw argument string and validate it. */
function extractTitleArg(raw) {
    const m = TITLE_ARG.exec(raw);
    if (!m) return { title: null, rest: raw };
    const value = m[3] ?? m[4] ?? m[2];
    if (value === undefined || value === '' || value.startsWith('--')) {
        return { error: '--title requires a pattern' };
    }
    const rest = raw.slice(0, m.index) + m[1] + raw.slice(m.index + m[0].length);
    if (TITLE_ARG.test(rest)) return { error: '--title given more than once' };
    try {
        new RegExp(value, 'i');
    } catch {
        return { error: `--title: invalid regex: ${value}` };
    }
    return { title: value, rest };
}

/**
 * Issues whose title matches `title` as a case-insensitive regex. No pattern keeps all.
 * `requireReady` also demands `ready-for-agent` (dropped by `--no-agent-ready`).
 */
export function filterByTitle(issues, title, { requireReady = false } = {}) {
    if (!title) return issues || [];
    const re = new RegExp(title, 'i');
    return (issues || []).filter((i) => re.test(i.title || '')
        && (!requireReady || (i.labels || []).includes(READY)));
}

/** A markdown task-list item: `- [ ]`, `* [x]`, `+ [X]`, with any leading indent. */
const TASK_LIST_LINE = /^\s*[-*+]\s*\[[ xX]\]/;

/**
 * Child issue numbers of an epic: native sub-issues UNION task-list refs in the body.
 *
 * Both sources are required. #2412 links its 8 children natively and its body carries only
 * an ordered list; #2371 and #2062 return [] from the sub-issues API and link children
 * exclusively through task lists.
 *
 * Body scanning is confined to task-list items and their indented continuation lines:
 *   - #2371 and #2062 both end `Depends on #2369.` — a sibling EPIC, not a child.
 *   - #2062's prose cites #493, which is unrelated.
 * The continuation rule is what finds #2062's `→ #2063`, which sits on the third line of
 * its item; matching only lines that begin with `- [ ]` drops it.
 *
 * The sibling-epic exclusion (`Depends on #2369.` not landing as a child) depends on that
 * note sitting un-indented at column 0. A body shaped `- [ ] #2383` followed by an INDENTED
 * `  Depends on #2369.` would read as a continuation line and pull the sibling epic back in.
 * #2371 escapes only because its dependency note is at column 0 after a blank line.
 */
export function collectEpicChildren({ epicNumber, subIssues, body }) {
    const numbers = new Set();

    for (const sub of subIssues || []) {
        const n = typeof sub === 'number' ? sub : sub && sub.number;
        if (Number.isInteger(n)) numbers.add(n);
    }

    let inItem = false;
    for (const line of String(body == null ? '' : body).split(/\r?\n/)) {
        if (TASK_LIST_LINE.test(line)) {
            inItem = true;
        } else if (inItem) {
            // An item continues onto indented, non-blank lines. A blank line or a line at
            // column 0 ends it.
            if (line.trim().length === 0 || !/^\s/.test(line)) {
                inItem = false;
                continue;
            }
        } else {
            continue;
        }
        for (const ref of line.match(/#\d+/g) || []) {
            numbers.add(Number.parseInt(ref.slice(1), 10));
        }
    }

    numbers.delete(epicNumber);
    return [...numbers].sort((a, b) => a - b);
}

/**
 * Split PRs into those inside the scope and those outside it.
 *
 * A PR is matched to an issue through `branchIssueNumber(pr.headRefName)`. A branch with no
 * numeric prefix (`copilot/...`) yields no issue number and is therefore out of scope under
 * any scope flag — correct, but invisible unless reported, which is why the caller gets both
 * halves rather than a filtered list.
 *
 * An unscoped call passes everything through.
 */
export function filterPrsToScope(prs, scope) {
    if (!scope) return { inScope: [...(prs || [])], outOfScope: [] };
    const allowed = new Set(scope.issueNumbers || []);
    const inScope = [];
    const outOfScope = [];
    for (const pr of prs || []) {
        const n = branchIssueNumber(pr && pr.headRefName);
        if (n !== null && allowed.has(n)) inScope.push(pr);
        else outOfScope.push(pr);
    }
    return { inScope, outOfScope };
}

/**
 * Issues lacking `ready-for-agent`. A scope flag bypasses that gate, so these are dispatched
 * anyway — the tick reports them so an ungroomed dispatch is a visible decision rather than a
 * silent one.
 */
export function ungroomedIssues(issues) {
    return (issues || []).filter((i) => !((i && i.labels) || []).includes(READY));
}

/**
 * True when a scoped run has delivered everything it was pointed at, which is the signal to
 * stop the loop instead of scheduling another wake.
 *
 * The dev manager's job is dispatch: a scope is complete when every scoped issue is closed,
 * merged, or **delivered to the pipeline as an open PR**, and no scoped lane is still in
 * flight. An open PR used to hold the scope open, back when this command also babysat PRs;
 * that work now belongs to /pr-unblock, /pr-review and /pr-ship, so waiting on it here would
 * keep the loop heartbeating over PRs it is no longer allowed to touch. A pending escalation
 * cannot produce a false stop — that issue's lane is still in flight, so the check fails on
 * its own.
 *
 * Never true for a null or empty scope: an empty scope aborts the tick elsewhere, and an
 * unscoped run has no natural end.
 *
 * @param {{scope: object|null, issueStates: Record<number,string>, mergedPrIssueNumbers: number[],
 *          openPrIssueNumbers: number[], inFlightIssueNumbers: number[]}} input
 */
export function isScopeComplete({
    scope,
    issueStates,
    mergedPrIssueNumbers,
    openPrIssueNumbers,
    inFlightIssueNumbers,
}) {
    if (!scope) return false;
    const numbers = (scope.issueNumbers || []).filter((n) => n !== scope.epic);
    if (numbers.length === 0) return false;

    const states = issueStates || {};
    const merged = new Set(mergedPrIssueNumbers || []);
    const open = new Set(openPrIssueNumbers || []);
    const inFlight = new Set(inFlightIssueNumbers || []);

    for (const n of numbers) {
        if (inFlight.has(n)) return false;
        if (states[n] === 'closed') continue;
        if (merged.has(n)) continue;
        if (open.has(n)) continue;
        return false;
    }
    return true;
}

/**
 * Blocked issue numbers that fall inside the scope — the set the tick reports on its
 * `Blocked:` line. Empty for an unscoped tick, which never holds anything back for a
 * dependency: blocked-by is a scope-only rule.
 */
export function blockedInScope(blockedIssueNumbers, scope) {
    if (!scope) return [];
    const allowed = new Set(scope.issueNumbers || []);
    return (blockedIssueNumbers || []).filter((n) => allowed.has(n));
}

/**
 * Candidates lacking `ready-for-agent` — scope-only, mirroring `blockedInScope`. Empty for
 * a null scope: the unscoped path always requires the label (it is the query itself, step
 * 6), so nothing dispatched there can ever be ungroomed. Delegates to `ungroomedIssues` for
 * the actual filter.
 */
export function ungroomedInScope(issues, scope) {
    if (!scope) return [];
    return ungroomedIssues(issues);
}

// ─────────────────────────────────────────────────────────────────────────────────
// Tick decisions (#2525). These used to live as prose in `.claude/commands/dev-manager.md`
// and were hand-executed by the model every tick. Each is pure and deterministic so the
// collector (`dev-manager-tick.mjs`) stays a thin I/O shell around tested logic — and so the
// defensive paragraphs the doc carried about hand-execution mistakes become assertions.
// ─────────────────────────────────────────────────────────────────────────────────

/**
 * The single normalized branch union that both candidate exclusion and the in-flight count
 * consume. They must never be computed from different inputs, or an issue could both occupy
 * a slot and be dispatched in the same tick.
 *
 * `git worktree list --porcelain` does not emit bare names — its branch lines read
 * `branch refs/heads/<name>`. `git branch --list` emits `  <name>`, `* <name>` or `+ <name>`,
 * and for a detached worktree a parenthesized pseudo-name that is not a branch at all.
 */
export function normalizeBranchUnion({ worktreePorcelain = '', branchList = '' } = {}) {
    const names = [];

    for (const line of String(worktreePorcelain).split(/\r?\n/)) {
        const m = /^branch\s+(\S+)\s*$/.exec(line);
        if (m) names.push(m[1].replace(/^refs\/heads\//, ''));
    }

    for (const line of String(branchList).split(/\r?\n/)) {
        const name = line.replace(/^[*+]?\s+/, '').replace(/^[*+]/, '').trim();
        // `* (HEAD detached at 1a2b3c4)` and friends are states, not branches.
        if (!name || name.startsWith('(')) continue;
        names.push(name.replace(/^refs\/heads\//, ''));
    }

    return [...new Set(names)];
}

/**
 * Lanes occupying a concurrency slot.
 *
 * A lane is in flight when a branch exists for an OPEN issue that has no pull request yet.
 * The count is global — the cap of 2 is a machine resource limit (this repo has hit disk
 * exhaustion from concurrent worktrees), not a per-scope budget, so a scope flag never
 * narrows it.
 *
 * A branch whose worktree carries a `.dev-manager-stalled` marker is excluded. That exclusion
 * is the entire mechanism by which the watchdog frees a slot: the worktree stays on disk for
 * inspection but stops consuming one. Without it two stalls would drive dispatch to zero
 * permanently. It applies ONLY here — a stalled lane's branch still exists, so its issue must
 * stay out of the candidate list and the freed slot goes to a different candidate.
 */
export function deriveInFlight({
    branches = [],
    issueStates = {},
    openPrIssueNumbers = [],
    mergedPrIssueNumbers = [],
    stalledBranchNumbers = [],
} = {}) {
    const withPr = new Set([...(openPrIssueNumbers || []), ...(mergedPrIssueNumbers || [])]);
    const stalled = new Set(stalledBranchNumbers || []);
    const out = new Set();

    for (const branch of branches) {
        const n = branchIssueNumber(branch);
        if (n === null) continue;
        if (stalled.has(n)) continue;
        if (withPr.has(n)) continue;
        if (issueStates[n] !== 'open') continue;
        out.add(n);
    }
    return [...out].sort((a, b) => a - b);
}

/** How many candidates may be dispatched this tick. */
export const CONCURRENCY_CAP = 2;

export function dispatchSlots({ inFlightCount = 0, skipDispatch = false } = {}) {
    if (skipDispatch) return 0;
    return Math.max(0, CONCURRENCY_CAP - inFlightCount);
}

// The autopilots write these into a draft PR's body when they could not resolve something.
// A draft attracts no review decision and no review comments, so without this a draft holding
// unresolved CRITICAL findings is labelled once and never looked at again.
const DRAFT_FINDING_FLAGS = [
    'Unresolved Critical/High code-review findings',
    'Frontend E2E failing',
    'Residual legacy-parity gaps',
];

export function hasUnresolvedFindingsBlock(body) {
    const text = String(body == null ? '' : body);
    return DRAFT_FINDING_FLAGS.some((flag) => text.includes(flag));
}

/**
 * The next wake.
 *
 * A fallback heartbeat, not the primary signal: a completed Workflow run re-invokes the loop
 * through a harness task notification, which is what makes the manager responsive. The
 * interval exists so the loop survives a run that hangs or dies without notifying (#2522).
 *
 * `null` under `--dry-run` — a dry run is a one-shot preview, not a loop tick, so it schedules
 * nothing at all.
 */
export function chooseWake({ dryRun = false, scopeComplete = false, pendingWork = false } = {}) {
    if (dryRun) return null;
    if (scopeComplete) return { stop: true };
    return { delaySeconds: pendingWork ? 1200 : 3600 };
}
