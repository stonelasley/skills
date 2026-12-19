import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    pagedGet, listOpenIssues, listPulls, searchPullsByHead, pullDetail, pullConversation,
    mergeableFromRest, reviewDecisionFromReviews, rollupFromRest, unresolvedFromThreads,
    toCliPull, authLogin, isGraphqlBlocked,
} from './gh-rest.mjs';

// A fake `gh` runner: routes `gh api <path>` to a handler, records every argv.
function fakeGh(routes) {
    const calls = [];
    const gh = (argv) => {
        calls.push(argv);
        assert.equal(argv[0], 'api', `only gh api may be called, got: gh ${argv.join(' ')}`);
        const path = argv.find((a, i) => i > 0 && !a.startsWith('-') && argv[i - 1] !== '-X' && argv[i - 1] !== '-f' && argv[i - 1] !== '--jq');
        for (const [pattern, handler] of routes) {
            const m = path.match(pattern);
            if (m) {
                const out = handler(m, argv);
                return out === undefined ? { ok: false, out: 'HTTP 404' } : { ok: true, out: typeof out === 'string' ? out : JSON.stringify(out) };
            }
        }
        return { ok: false, out: `no route for ${path}` };
    };
    return { gh, calls };
}

const pr = (n, extra = {}) => ({ number: n, title: `pr ${n}`, state: 'open', head: { ref: `${n}-x`, sha: `sha${n}` }, draft: false, body: '', labels: [], user: { login: 'me' }, ...extra });

test('pagedGet walks pages until a short one', () => {
    const { gh, calls } = fakeGh([[/items\?.*page=(\d+)/, (m) => (m[1] === '1' ? Array(100).fill({}) : [{}, {}])]]);
    assert.equal(pagedGet(gh, 'repos/{owner}/{repo}/items?state=open').length, 102);
    assert.equal(calls.length, 2);
    assert.match(calls[0][1], /\?state=open&per_page=100&page=1$/);
});

test('listOpenIssues drops PRs and maps labels to objects', () => {
    const { gh, calls } = fakeGh([[/\/issues\?/, () => [
        { number: 1, title: 'a', state: 'open', labels: [{ name: 'ready' }], assignees: [] },
        { number: 2, title: 'pr', state: 'open', labels: [], pull_request: {} },
    ]]]);
    assert.deepEqual(listOpenIssues(gh, { label: 'ready' }).map((i) => [i.number, i.labels[0].name]), [[1, 'ready']]);
    assert.match(calls[0][1], /labels=ready/);
});

test('listPulls: merged filters on merged_at, label and author filter client-side', () => {
    const { gh, calls } = fakeGh([[/\/pulls\?state=(\w+)/, (m) => (m[1] === 'closed'
        ? [pr(1, { state: 'closed', merged_at: 't' }), pr(2, { state: 'closed', merged_at: null })]
        : [pr(3, { labels: [{ name: 'dev-manager' }] }), pr(4, { user: { login: 'other' } })])]]);
    assert.deepEqual(listPulls(gh, { state: 'merged' }).map((p) => [p.number, p.state, p.headRefName]), [[1, 'MERGED', '1-x']]);
    assert.deepEqual(listPulls(gh, { label: 'dev-manager' }).map((p) => p.number), [3]);
    assert.deepEqual(listPulls(gh, { author: 'me' }).map((p) => p.number), [3]);
    assert.match(calls[0][1], /state=closed/);
});

test('searchPullsByHead queries issue search scoped to repo and PRs', () => {
    const { gh, calls } = fakeGh([[/^search\/issues/, () => ({ items: [{ number: 9, state: 'open' }] })]]);
    assert.deepEqual(searchPullsByHead(gh, 'o/r', '161-'), [{ number: 9, state: 'OPEN' }]);
    assert.equal(decodeURIComponent(calls[0][1].match(/q=([^&]+)/)[1]), 'repo:o/r is:pr head:161-');
});

test('pullDetail assembles mergeable, rollup and review decision from REST', () => {
    const { gh } = fakeGh([
        [/pulls\/5$/, () => pr(5, { mergeable: true })],
        [/commits\/sha5\/check-runs/, () => ({ check_runs: [{ status: 'completed', conclusion: 'success' }, { status: 'in_progress', conclusion: null }] })],
        [/commits\/sha5\/status/, () => ({ statuses: [{ state: 'success' }] })],
        [/pulls\/5\/reviews/, () => [{ user: { login: 'h' }, state: 'APPROVED' }]],
    ]);
    const d = pullDetail(gh, 5);
    assert.equal(d.mergeable, 'MERGEABLE');
    assert.equal(d.reviewDecision, 'APPROVED');
    assert.deepEqual(d.statusCheckRollup, [
        { status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS', conclusion: '' }, { state: 'SUCCESS' }]);
});

test('pullConversation: thread count is null when the ccr route is unavailable', () => {
    const { gh } = fakeGh([[/issues\/5\/comments/, () => [{ body: 'hi', created_at: 't' }]]]);
    assert.deepEqual(pullConversation(gh, 5), { comments: [{ body: 'hi', createdAt: 't' }], unresolvedThreadCount: null });
});

test('adapters', () => {
    assert.deepEqual([true, false, null, undefined].map(mergeableFromRest), ['MERGEABLE', 'CONFLICTING', 'UNKNOWN', 'UNKNOWN']);
    const rv = (who, state) => ({ user: { login: who }, state });
    assert.equal(reviewDecisionFromReviews([]), 'REVIEW_REQUIRED');
    assert.equal(reviewDecisionFromReviews([rv('a', 'CHANGES_REQUESTED'), rv('a', 'APPROVED')]), 'APPROVED');
    assert.equal(reviewDecisionFromReviews([rv('a', 'APPROVED'), rv('b', 'CHANGES_REQUESTED')]), 'CHANGES_REQUESTED');
    assert.equal(reviewDecisionFromReviews([rv('a', 'CHANGES_REQUESTED'), rv('a', 'DISMISSED'), rv('a', 'COMMENTED')]), 'REVIEW_REQUIRED');
    assert.deepEqual(rollupFromRest(null, null), []);
    assert.equal(unresolvedFromThreads([{ isResolved: true }, { is_resolved: false }, {}]), 2);
    assert.equal(unresolvedFromThreads({ threads: [{ resolved: false }] }), 1);
    assert.equal(unresolvedFromThreads(null), null);
    assert.equal(toCliPull(pr(1, { draft: true })).isDraft, true);
    assert.equal(isGraphqlBlocked('HTTP 403: GitHub GraphQL is not available from Claude Code sessions'), true);
});

test('authLogin uses gh api user, never gh auth status', () => {
    const { gh, calls } = fakeGh([[/^user$/, () => 'me\n']]);
    assert.equal(authLogin(gh), 'me');
    assert.deepEqual(calls[0], ['api', 'user', '--jq', '.login']);
});
