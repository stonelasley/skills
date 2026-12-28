// GitHub access for the tick scripts. REST for everything REST can do, because `gh pr|issue|repo`
// porcelain and `gh api graphql` are refused in some environments (cloud sessions). The two
// batched lookups try GraphQL first (one round trip per 50-100 numbers) and fall back to REST.
// Shapes match what the callers read from `gh pr list --json ...`, so pure logic is unchanged.

const UPPER = (s) => (s == null ? '' : String(s).toUpperCase());

export function makeGithub(gh) {
    function json(argv, fallback) {
        const r = gh(argv, { allowFail: true });
        if (!r.ok) return fallback;
        try { return JSON.parse(r.out); } catch { return fallback; }
    }
    const api = (path, fallback) => json(['api', path], fallback);

    function slug() {
        const r = gh(['api', 'repos/{owner}/{repo}', '--jq', '.full_name'], { allowFail: true });
        return r.ok ? r.out.trim() : '';
    }

    function graphql(query, vars = {}) {
        const argv = ['api', 'graphql', '-f', `query=${query}`];
        for (const [k, v] of Object.entries(vars)) argv.push('-F', `${k}=${v}`);
        const payload = json(argv, null);
        return payload && payload.data ? payload.data : null;
    }

    let loginCache = null;
    function login() {
        if (loginCache === null) {
            const r = gh(['api', 'user', '--jq', '.login'], { allowFail: true });
            loginCache = r.ok ? r.out.trim() : '';
        }
        return loginCache;
    }

    function pages(path, limit) {
        const out = [];
        const sep = path.includes('?') ? '&' : '?';
        for (let page = 1; out.length < limit; page += 1) {
            const batch = api(`${path}${sep}per_page=100&page=${page}`, null);
            if (!Array.isArray(batch) || batch.length === 0) break;
            out.push(...batch);
            if (batch.length < 100) break;
        }
        return out.slice(0, limit);
    }

    const labelNames = (raw) => (raw.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
    function toPr(raw) {
        return {
            number: raw.number,
            title: raw.title || '',
            headRefName: raw.head && raw.head.ref,
            headRefOid: raw.head && raw.head.sha,
            isDraft: !!raw.draft,
            body: raw.body || '',
            labels: labelNames(raw).map((name) => ({ name })),
            state: raw.merged_at ? 'MERGED' : UPPER(raw.state),
            author: { login: raw.user && raw.user.login },
        };
    }

    /** state: open | merged | all. Label and '@me' author are filtered client-side. */
    function listPrs({ state = 'open', label = null, author = null, limit = 100 } = {}) {
        const restState = state === 'merged' ? 'closed' : state;
        const me = author === '@me' ? login() : author;
        const keep = (p) => (state !== 'merged' || p.state === 'MERGED')
            && (!label || p.labels.some((l) => l.name === label))
            && (!me || p.author.login === me);
        const scan = label || me || state === 'merged' ? Math.max(limit, 300) : limit;
        return pages(`repos/{owner}/{repo}/pulls?state=${restState}`, scan).map(toPr).filter(keep).slice(0, limit);
    }

    function listIssues({ label = null, limit = 500 } = {}) {
        const q = label ? `&labels=${encodeURIComponent(label)}` : '';
        return pages(`repos/{owner}/{repo}/issues?state=open${q}`, limit)
            .filter((i) => !i.pull_request)
            .map((i) => ({ number: i.number, title: i.title || '', labels: labelNames(i), assignees: i.assignees || [] }));
    }

    /** PRs (any state) whose head branch matches, via the search API's `head:` qualifier. */
    function prsByHead(head, repoSlug) {
        const res = json(['api', '-X', 'GET', 'search/issues', '-f', `q=repo:${repoSlug} is:pr head:${head}`, '-f', 'per_page=20'], null);
        return ((res && res.items) || []).map((i) => ({
            number: i.number,
            state: i.pull_request && i.pull_request.merged_at ? 'MERGED' : UPPER(i.state),
        }));
    }

    function mergeable(n) {
        const raw = api(`repos/{owner}/{repo}/pulls/${n}`, null);
        if (!raw || raw.mergeable == null) return 'UNKNOWN';
        return raw.mergeable ? 'MERGEABLE' : 'CONFLICTING';
    }

    /** Latest review per reviewer: any CHANGES_REQUESTED wins, else any APPROVED, else ''. */
    function reviewDecision(n) {
        const latest = new Map();
        for (const r of pages(`repos/{owner}/{repo}/pulls/${n}/reviews`, 300)) {
            const who = r.user && r.user.login;
            if (!who || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) continue;
            latest.set(who, r.state);
        }
        const states = [...latest.values()];
        if (states.includes('CHANGES_REQUESTED')) return 'CHANGES_REQUESTED';
        return states.includes('APPROVED') ? 'APPROVED' : '';
    }

    /** CheckRun + StatusContext entries in the GraphQL rollup shape ciState() reads. */
    function checkRollup(sha) {
        if (!sha) return [];
        const runs = (api(`repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`, { check_runs: [] }).check_runs || [])
            .map((c) => ({ __typename: 'CheckRun', name: c.name, status: UPPER(c.status), conclusion: UPPER(c.conclusion) }));
        const statuses = (api(`repos/{owner}/{repo}/commits/${sha}/status`, { statuses: [] }).statuses || [])
            .map((s) => ({ __typename: 'StatusContext', context: s.context, state: UPPER(s.state) }));
        return [...runs, ...statuses];
    }

    /** PRs with the fields `gh pr list --json number,...,mergeable,reviewDecision,statusCheckRollup` gave. */
    function listPrsFull(opts) {
        return listPrs(opts).map((pr) => ({
            ...pr,
            mergeable: mergeable(pr.number),
            reviewDecision: reviewDecision(pr.number),
            statusCheckRollup: checkRollup(pr.headRefOid),
        }));
    }

    function issueBody(n) {
        const raw = api(`repos/{owner}/{repo}/issues/${n}`, null);
        return (raw && raw.body) || '';
    }

    function createLabel(name, color, description) {
        return gh(['api', '-X', 'POST', 'repos/{owner}/{repo}/labels', '-f', `name=${name}`,
            '-f', `color=${color}`, '-f', `description=${description}`], { allowFail: true });
    }

    function squashMerge(n) {
        return gh(['api', '-X', 'PUT', `repos/{owner}/{repo}/pulls/${n}/merge`, '-f', 'merge_method=squash'], { allowFail: true });
    }

    /** `{ n: 'open'|'closed'|'unknown' }`. GraphQL batches; REST is one call per number. */
    function issueStates(numbers, repoSlug) {
        const states = {};
        const unique = [...new Set(numbers)].filter((n) => Number.isInteger(n));
        if (unique.length === 0 || !repoSlug) return states;
        const [owner, name] = repoSlug.split('/');
        for (let i = 0; i < unique.length; i += 100) {
            const chunk = unique.slice(i, i + 100);
            const fields = chunk.map((n) => `i${n}: issue(number: ${n}) { state }`).join('\n');
            const data = graphql(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`, { owner, name });
            const repo = data && data.repository;
            for (const n of chunk) {
                if (repo) {
                    const node = repo[`i${n}`];
                    states[n] = node && node.state ? String(node.state).toLowerCase() : 'unknown';
                } else {
                    const raw = api(`repos/{owner}/{repo}/issues/${n}`, null);
                    states[n] = raw && raw.state ? raw.state : 'unknown';
                }
            }
        }
        return states;
    }

    function restThreads(n) {
        const threads = api(`repos/{owner}/{repo}/pulls/${n}/ccr/review_threads`, null);
        if (!Array.isArray(threads)) return null;
        return threads.filter((t) => t && !t.resolved).length;
    }

    /** Per-PR head oid, unresolved-thread count and conversation comments. */
    function prDetails(numbers, repoSlug) {
        const details = {};
        const unique = [...new Set(numbers)].filter((n) => Number.isInteger(n));
        if (unique.length === 0 || !repoSlug) return details;
        const [owner, name] = repoSlug.split('/');
        for (let i = 0; i < unique.length; i += 50) {
            const chunk = unique.slice(i, i + 50);
            const fields = chunk.map((n) =>
                `p${n}: pullRequest(number: ${n}) { headRefOid reviewThreads(first: 100) { nodes { isResolved } } comments(last: 100) { nodes { body createdAt } } }`).join('\n');
            const data = graphql(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`, { owner, name });
            const repo = data && data.repository;
            for (const n of chunk) {
                let entry;
                if (repo) {
                    const node = repo[`p${n}`];
                    if (!node) continue;
                    entry = {
                        headRefOid: node.headRefOid,
                        unresolvedThreadCount: (node.reviewThreads.nodes || []).filter((t) => t && !t.isResolved).length,
                        comments: (node.comments.nodes || []).map((c) => ({ body: (c && c.body) || '', createdAt: c && c.createdAt })),
                    };
                } else {
                    const pr = api(`repos/{owner}/{repo}/pulls/${n}`, null);
                    if (!pr) continue;
                    const all = pages(`repos/{owner}/{repo}/issues/${n}/comments`, 1000);
                    const unresolved = restThreads(n);
                    entry = {
                        headRefOid: pr.head && pr.head.sha,
                        unresolvedThreadCount: unresolved === null ? 0 : unresolved,
                        threadsUnknown: unresolved === null,
                        comments: all.slice(-100).map((c) => ({ body: c.body || '', createdAt: c.created_at })),
                    };
                }
                entry.commentBodies = entry.comments.map((c) => c.body);
                details[n] = entry;
            }
        }
        return details;
    }

    return {
        slug, graphql, login, listPrs, listPrsFull, listIssues, prsByHead, mergeable, reviewDecision,
        checkRollup, issueBody, createLabel, squashMerge, issueStates, prDetails,
    };
}
