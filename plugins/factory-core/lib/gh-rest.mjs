// REST-only GitHub calls for the tick scripts.
//
// `gh pr …`, `gh issue …`, `gh repo view` and `gh label list` run on GraphQL, and `gh auth status`
// can misreport a working token. Some environments (Claude Code cloud sessions) refuse GraphQL
// outright, which silently emptied every list a tick reads. Everything here is `gh api` REST,
// which works everywhere, and returns the same shapes the `gh … --json` calls did so the
// pure logic in dev-manager-select.mjs and pr-pipeline.mjs is unchanged.
//
// Every function takes `gh(argv, opts) -> { ok, out }`, the runner each tick already has, so
// tests can pass a fake.

export function ghJsonWith(gh) {
    return (argv, fallback) => {
        const r = gh(argv, { allowFail: true });
        if (!r.ok) return fallback;
        try {
            return JSON.parse(r.out);
        } catch {
            return fallback;
        }
    };
}

export function isGraphqlBlocked(out) {
    return /GraphQL is not available|graphql.*(403|forbidden)/i.test(String(out || ''));
}

/** GET a list endpoint page by page (`--paginate` can stop after one page in some environments). */
export function pagedGet(gh, path, { limit = 1000 } = {}) {
    const ghJson = ghJsonWith(gh);
    const sep = path.includes('?') ? '&' : '?';
    const all = [];
    for (let page = 1; all.length < limit; page++) {
        const batch = ghJson(['api', `${path}${sep}per_page=100&page=${page}`], null);
        if (!Array.isArray(batch)) break;
        all.push(...batch);
        if (batch.length < 100) break;
    }
    return all.slice(0, limit);
}

export function repoSlug(gh) {
    const r = gh(['api', 'repos/{owner}/{repo}', '--jq', '.full_name'], { allowFail: true });
    return r.ok ? r.out.trim() : '';
}

/** Whether gh can reach the API as someone. Replaces `gh auth status`, which can misreport. */
export function authLogin(gh) {
    const r = gh(['api', 'user', '--jq', '.login'], { allowFail: true });
    return r.ok ? r.out.trim() : '';
}

/** Create a label if missing. An existing label answers 422, which is fine. */
export function ensureLabel(gh, name, color, description) {
    return gh(['api', '-X', 'POST', 'repos/{owner}/{repo}/labels',
        '-f', `name=${name}`, '-f', `color=${color}`, '-f', `description=${description}`], { allowFail: true });
}

// ── shape adapters: REST payload -> the `gh … --json` shape callers expect ─────────

const labelObjs = (labels) => (labels || []).map((l) => (typeof l === 'string' ? { name: l } : { name: l.name }));

export function toCliIssue(raw) {
    return {
        number: raw.number,
        title: raw.title || '',
        state: String(raw.state || '').toUpperCase(),
        body: raw.body || '',
        labels: labelObjs(raw.labels),
        assignees: (raw.assignees || []).map((a) => ({ login: a.login })),
    };
}

/** REST `mergeable` is true / false / null (not computed yet). */
export function mergeableFromRest(value) {
    if (value === true) return 'MERGEABLE';
    if (value === false) return 'CONFLICTING';
    return 'UNKNOWN';
}

export function toCliPull(raw) {
    return {
        number: raw.number,
        title: raw.title || '',
        state: raw.merged_at ? 'MERGED' : String(raw.state || '').toUpperCase(),
        headRefName: (raw.head && raw.head.ref) || '',
        headRefOid: (raw.head && raw.head.sha) || '',
        isDraft: !!raw.draft,
        // List payloads omit `mergeable`; only the single-PR GET computes it.
        mergeable: mergeableFromRest(raw.mergeable),
        body: raw.body || '',
        labels: labelObjs(raw.labels),
        author: { login: (raw.user && raw.user.login) || '' },
    };
}

/**
 * GraphQL's `reviewDecision` from the REST reviews list: each reviewer's latest decisive review
 * counts; any CHANGES_REQUESTED wins, then any APPROVED, else REVIEW_REQUIRED.
 */
export function reviewDecisionFromReviews(reviews) {
    const latest = new Map();
    for (const r of reviews || []) {
        const state = String((r && r.state) || '').toUpperCase();
        const who = r && r.user && r.user.login;
        if (!who) continue;
        if (state === 'APPROVED' || state === 'CHANGES_REQUESTED') latest.set(who, state);
        else if (state === 'DISMISSED') latest.delete(who);
    }
    const states = [...latest.values()];
    if (states.includes('CHANGES_REQUESTED')) return 'CHANGES_REQUESTED';
    if (states.includes('APPROVED')) return 'APPROVED';
    return 'REVIEW_REQUIRED';
}

/** GraphQL's `statusCheckRollup` from check runs plus the legacy combined status. */
export function rollupFromRest(checkRuns, combinedStatus) {
    const runs = ((checkRuns && checkRuns.check_runs) || []).map((c) => ({
        status: String(c.status || '').toUpperCase(),
        // An unfinished run has no conclusion; ciState reads that as pending.
        conclusion: c.status === 'completed' ? String(c.conclusion || '').toUpperCase() : '',
    }));
    const statuses = ((combinedStatus && combinedStatus.statuses) || []).map((s) => ({ state: String(s.state || '').toUpperCase() }));
    return [...runs, ...statuses];
}

/** Unresolved count from the cloud `ccr/review_threads` route; tolerant of its envelope. */
export function unresolvedFromThreads(payload) {
    const list = Array.isArray(payload) ? payload : ((payload && (payload.threads || payload.review_threads || payload.nodes)) || null);
    if (!Array.isArray(list)) return null;
    return list.filter((t) => t && !(t.isResolved ?? t.is_resolved ?? t.resolved)).length;
}

// ── reads ────────────────────────────────────────────────────────────────────────

/** Open issues (PRs excluded), optionally with one label. */
export function listOpenIssues(gh, { label = null, limit = 500 } = {}) {
    const q = label ? `&labels=${encodeURIComponent(label)}` : '';
    return pagedGet(gh, `repos/{owner}/{repo}/issues?state=open${q}`, { limit: limit * 2 })
        .filter((i) => !i.pull_request).slice(0, limit).map(toCliIssue);
}

export function issueBody(gh, number) {
    const raw = ghJsonWith(gh)(['api', `repos/{owner}/{repo}/issues/${number}`], null);
    return (raw && raw.body) || '';
}

/** state: 'open' | 'merged' | 'all'. label and author filter client-side (the pulls API has neither). */
export function listPulls(gh, { state = 'open', label = null, author = null, limit = 100 } = {}) {
    const apiState = state === 'merged' ? 'closed' : state;
    // Merged PRs are a subset of closed ones, so read more than `limit` before filtering.
    const raw = pagedGet(gh, `repos/{owner}/{repo}/pulls?state=${apiState}&sort=updated&direction=desc`,
        { limit: state === 'merged' || label || author ? limit * 3 : limit });
    return raw
        .filter((p) => state !== 'merged' || p.merged_at)
        .filter((p) => !label || (p.labels || []).some((l) => l.name === label))
        .filter((p) => !author || (p.user && p.user.login) === author)
        .slice(0, limit)
        .map(toCliPull);
}

/** PRs whose head branch matches `head:<prefix>` in issue search (what `gh pr list --search` used). */
export function searchPullsByHead(gh, slug, head, { limit = 20 } = {}) {
    const q = encodeURIComponent(`repo:${slug} is:pr head:${head}`);
    const res = ghJsonWith(gh)(['api', `search/issues?q=${q}&per_page=${limit}`], null);
    return ((res && res.items) || []).map((i) => ({ number: i.number, state: String(i.state || '').toUpperCase() }));
}

/** One PR in the full `gh pr view --json` shape the pipeline assesses: 4 REST reads. */
export function pullDetail(gh, number) {
    const ghJson = ghJsonWith(gh);
    const raw = ghJson(['api', `repos/{owner}/{repo}/pulls/${number}`], null);
    if (!raw) return null;
    const pr = toCliPull(raw);
    const sha = pr.headRefOid;
    pr.statusCheckRollup = rollupFromRest(
        ghJson(['api', `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`], null),
        ghJson(['api', `repos/{owner}/{repo}/commits/${sha}/status`], null));
    pr.reviewDecision = reviewDecisionFromReviews(pagedGet(gh, `repos/{owner}/{repo}/pulls/${number}/reviews`));
    return pr;
}

/** Comment bodies (oldest first, last 100) and the unresolved-thread count, or null if unknown. */
export function pullConversation(gh, number) {
    const comments = pagedGet(gh, `repos/{owner}/{repo}/issues/${number}/comments`, { limit: 1000 })
        .slice(-100).map((c) => ({ body: c.body || '', createdAt: c.created_at }));
    const threads = ghJsonWith(gh)(['api', `repos/{owner}/{repo}/pulls/${number}/ccr/review_threads`], null);
    return { comments, unresolvedThreadCount: unresolvedFromThreads(threads) };
}

// ── writes ───────────────────────────────────────────────────────────────────────

export function squashMerge(gh, number) {
    return gh(['api', '-X', 'PUT', `repos/{owner}/{repo}/pulls/${number}/merge`, '-f', 'merge_method=squash'], { allowFail: true });
}
