import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('./dev-manager-cli.mjs', import.meta.url));

const run = (args = [], stdin = '') =>
    JSON.parse(execFileSync(process.execPath, [CLI, ...args], { input: stdin, encoding: 'utf8' }));

test('--parse-args returns the parsed scope', () => {
    const out = run(['--parse-args', '--epic 2412 --dry-run']);
    assert.equal(out.kind, 'epic');
    assert.equal(out.epic, 2412);
    assert.equal(out.dryRun, true);
    assert.equal(out.error, null);
});

test('--parse-args surfaces a parse error', () => {
    const out = run(['--parse-args', '--epic 1 --issues 2']);
    assert.match(out.error, /cannot be combined/);
});

test('--epic-children unions sub-issues with body task lists', () => {
    const stdin = JSON.stringify({
        subIssues: [{ number: 2413 }],
        // #2062 appears on a task-list line so it lands in the raw candidate set, then must be
        // deleted as the epic itself. That deletion only happens if argv[1] parses to 2062 — a
        // mis-wire yielding NaN makes `numbers.delete(NaN)` a harmless no-op and would leave
        // #2062 sitting in `children`, which nothing else in this fixture would catch.
        body: '- [ ] #2062\n- [ ] #2063\n\nDepends on #2369.',
    });
    const out = run(['--epic-children', '2062'], stdin);
    assert.deepEqual(out, { children: [2063, 2413] });
    assert.ok(!out.children.includes(2062), 'the epic must never list itself as its own child');
});

test('default mode is unchanged when no scope is supplied', () => {
    const stdin = JSON.stringify({
        issues: [
            { number: 1, title: 'a', labels: ['ready-for-agent'], assignees: [] },
            { number: 2, title: 'b', labels: ['port', 'ready-for-agent'], assignees: [{ login: 'x' }] },
        ],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [1], worktreeBranches: [],
    });
    const out = run([], stdin);
    // Issue 1 is now excluded via the merged-PR exclusion, which the CLI wrapper previously
    // omitted from its call to `selectCandidates` and is now wired through (see spec/plan).
    assert.deepEqual(out.candidates, [], 'issue 1 is excluded once mergedPrIssueNumbers reaches selectCandidates');
    assert.deepEqual(out.assigned, [{ number: 2, title: 'b' }]);
    assert.equal(out.scopeComplete, false);
});

test('default mode reports scoped candidates, blocked, ungroomed, and PR split', () => {
    const stdin = JSON.stringify({
        issues: [
            { number: 2063, title: 'foundation', labels: [], assignees: [], state: 'open' },
            { number: 2041, title: 'salesorders', labels: [], assignees: [], state: 'open' },
            { number: 2040, title: 'credits', labels: ['ready-for-agent'], assignees: [], state: 'open' },
        ],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
        scope: { kind: 'issues', epic: null, issueNumbers: [2063, 2041, 2040] },
        blockedIssueNumbers: [2041],
        prs: [{ number: 900, headRefName: '02040-credits' }, { number: 901, headRefName: 'copilot/x' }],
        issueStates: { 2063: 'open', 2041: 'open', 2040: 'open' },
        openScopedPrCount: 1,
        inFlightIssueNumbers: [],
    });
    const out = run([], stdin);
    assert.deepEqual(out.candidates.map(c => c.number), [2040, 2063]);
    assert.deepEqual(out.blocked, [2041]);
    assert.deepEqual(out.ungroomed, [2063], 'only candidates lacking ready-for-agent');
    assert.deepEqual(out.scopedPrs.map(p => p.number), [900]);
    assert.deepEqual(out.outOfScopePrs.map(p => p.number), [901]);
    assert.equal(out.scopeComplete, false);
});

test('--epic-children error path still returns children so a caller reading .children never sees undefined', () => {
    let out;
    try {
        out = JSON.parse(execFileSync(process.execPath, [CLI, '--epic-children', '2062'], {
            input: 'not json', encoding: 'utf8',
        }));
    } catch (err) {
        out = JSON.parse(err.stdout);
    }
    assert.deepEqual(out.children, []);
    assert.ok(out.error, 'expected a non-empty error message');
});

test('default mode reports scopeComplete when the scoped work is delivered', () => {
    const stdin = JSON.stringify({
        issues: [],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [2063], worktreeBranches: [],
        scope: { kind: 'issues', epic: null, issueNumbers: [2063, 2040] },
        issueStates: { 2063: 'open', 2040: 'closed' },
        openScopedPrCount: 0,
        inFlightIssueNumbers: [],
    });
    assert.equal(run([], stdin).scopeComplete, true);
});
