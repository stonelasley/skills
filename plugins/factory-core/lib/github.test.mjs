import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeGithub } from './github.mjs';

// Fake `gh`: routes argv to canned JSON; GraphQL refused unless `graphqlData` is given.
function fakeGh(routes, { graphqlData = null } = {}) {
    const calls = [];
    const gh = (argv) => {
        calls.push(argv.join(' '));
        if (argv[1] === 'graphql') {
            return graphqlData ? { ok: true, out: JSON.stringify({ data: graphqlData }) } : { ok: false, out: 'HTTP 403' };
        }
        const key = argv.filter((a) => !a.startsWith('-')).slice(1).join(' ');
        for (const [pattern, value] of routes) {
            if (key.includes(pattern)) {
                const out = typeof value === 'string' ? value : JSON.stringify(value);
                return { ok: true, out };
            }
        }
        return { ok: false, out: `no route: ${key}` };
    };
    return { gh, calls };
}

const pr = (n, extra = {}) => ({ number: n, title: `t${n}`, head: { ref: `${n}-x`, sha: `sha${n}` }, draft: false,
    body: '', labels: [{ name: 'dev-manager' }], state: 'open', merged_at: null, user: { login: 'me' }, ...extra });

test('listPrs maps REST to the gh --json shape and filters label, author and merged', () => {
    const { gh } = fakeGh([
        ['user', 'me'],
        ['pulls?state=closed', [pr(1, { state: 'closed', merged_at: '2026-01-01' }), pr(2, { state: 'closed' })]],
        ['pulls?state=open', [pr(3), pr(4, { labels: [], user: { login: 'other' } })]],
    ]);
    const G = makeGithub(gh);
    assert.deepEqual(G.listPrs({ state: 'merged' }).map((p) => p.number), [1]);
    const open = G.listPrs({ state: 'open', label: 'dev-manager' });
    assert.deepEqual(open.map((p) => [p.number, p.headRefName, p.headRefOid, p.state]), [[3, '3-x', 'sha3', 'OPEN']]);
    assert.deepEqual(G.listPrs({ state: 'open', author: '@me' }).map((p) => p.number), [3]);
});

test('user login: `gh api user --jq .login` prints a bare login', () => {
    const { gh } = fakeGh([['user', 'me\n']]);
    assert.equal(makeGithub(gh).login(), 'me');
});

test('listIssues drops PRs; mergeable and reviewDecision follow GraphQL semantics', () => {
    const { gh } = fakeGh([
        ['issues?state=open', [{ number: 5, title: 'a', labels: [{ name: 'x' }] }, { number: 6, pull_request: {} }]],
        ['pulls/7/reviews', [{ user: { login: 'a' }, state: 'CHANGES_REQUESTED' }, { user: { login: 'a' }, state: 'APPROVED' },
            { user: { login: 'b' }, state: 'COMMENTED' }]],
        ['pulls/8/reviews', [{ user: { login: 'a' }, state: 'APPROVED' }, { user: { login: 'b' }, state: 'CHANGES_REQUESTED' }]],
        ['pulls/7', { mergeable: null }],
        ['pulls/9', { mergeable: false }],
    ]);
    const G = makeGithub(gh);
    assert.deepEqual(G.listIssues().map((i) => [i.number, i.labels]), [[5, ['x']]]);
    assert.equal(G.mergeable(7), 'UNKNOWN');
    assert.equal(G.mergeable(9), 'CONFLICTING');
    assert.equal(G.reviewDecision(7), 'APPROVED');
    assert.equal(G.reviewDecision(8), 'CHANGES_REQUESTED');
});

test('checkRollup yields entries ciState reads (conclusion/state, upper-cased)', () => {
    const { gh } = fakeGh([
        ['check-runs', { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'failure' }] }],
        ['/status', { statuses: [{ context: 'ext', state: 'pending' }] }],
    ]);
    assert.deepEqual(makeGithub(gh).checkRollup('abc'), [
        { __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' },
        { __typename: 'StatusContext', context: 'ext', state: 'PENDING' },
    ]);
});

test('issueStates: GraphQL batch when available, REST per number when refused', () => {
    const gql = fakeGh([], { graphqlData: { repository: { i1: { state: 'OPEN' }, i2: null } } });
    assert.deepEqual(makeGithub(gql.gh).issueStates([1, 2], 'o/r'), { 1: 'open', 2: 'unknown' });
    const rest = fakeGh([['issues/1', { state: 'closed' }]]);
    assert.deepEqual(makeGithub(rest.gh).issueStates([1, 2], 'o/r'), { 1: 'closed', 2: 'unknown' });
});

test('prDetails falls back to REST: ccr threads, else unknown and flagged', () => {
    const withCcr = fakeGh([
        ['ccr/review_threads', [{ resolved: false }, { resolved: true }]],
        ['issues/3/comments', [{ body: 'hi', created_at: 'T' }]],
        ['pulls/3', pr(3)],
    ]);
    assert.deepEqual(makeGithub(withCcr.gh).prDetails([3], 'o/r')[3], {
        headRefOid: 'sha3', unresolvedThreadCount: 1, threadsUnknown: false,
        comments: [{ body: 'hi', createdAt: 'T' }], commentBodies: ['hi'],
    });
    const noCcr = fakeGh([['issues/3/comments', []], ['pulls/3', pr(3)]]);
    const d = makeGithub(noCcr.gh).prDetails([3], 'o/r')[3];
    assert.equal(d.threadsUnknown, true);
    assert.equal(d.unresolvedThreadCount, 0);
});

test('writes use REST verbs: squash merge and label create', () => {
    const { gh, calls } = fakeGh([['merge', '{}'], ['labels', '{}']]);
    const G = makeGithub(gh);
    G.squashMerge(12);
    G.createLabel('x', 'fff', 'd');
    assert.match(calls[0], /api -X PUT repos\/\{owner\}\/\{repo\}\/pulls\/12\/merge -f merge_method=squash/);
    assert.match(calls[1], /api -X POST repos\/\{owner\}\/\{repo\}\/labels -f name=x/);
});
