import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    orderByPriority,
    selectCandidates,
    routeFor,
    modeFor,
    ENGINE_WORKFLOW,
    workflowFor,
    branchPrefix,
    branchIssueNumber,
    hasAssignee,
    assignedIssues,
    parseScopeArgs,
    filterByTitle,
    collectEpicChildren,
    filterPrsToScope,
    ungroomedIssues,
    ungroomedInScope,
    isScopeComplete,
    blockedInScope,
} from './dev-manager-select.mjs';

const iss = (number, labels = []) => ({ number, title: `issue ${number}`, labels, assignees: [] });
const assignedTo = (number, ...logins) => ({
    ...iss(number),
    assignees: logins.map((login) => ({ login })),
});

test('orders p0 before p1 before p2 before unlabelled', () => {
    const input = [iss(10), iss(11, ['priority:p2']), iss(12, ['priority:p0']), iss(13, ['priority:p1'])];
    assert.deepEqual(orderByPriority(input).map(i => i.number), [12, 13, 11, 10]);
});

test('orders oldest-first (ascending number) within a tier', () => {
    const input = [iss(30, ['priority:p1']), iss(10, ['priority:p1']), iss(20, ['priority:p1'])];
    assert.deepEqual(orderByPriority(input).map(i => i.number), [10, 20, 30]);
});

test('does not mutate its input', () => {
    const input = [iss(2, ['priority:p2']), iss(1, ['priority:p0'])];
    orderByPriority(input);
    assert.deepEqual(input.map(i => i.number), [2, 1]);
});

test('excludes issues that already have an open PR', () => {
    const out = selectCandidates({
        issues: [iss(1), iss(2)],
        openPrIssueNumbers: [2], mergedPrIssueNumbers: [], worktreeBranches: [],
    });
    assert.deepEqual(out.map(i => i.number), [1]);
});

test('excludes issues whose PR already merged', () => {
    const out = selectCandidates({
        issues: [iss(1), iss(2)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [2], worktreeBranches: [],
    });
    assert.deepEqual(out.map(i => i.number), [1]);
});

test('excludes issues with an existing worktree branch, zero-padded to 5 digits', () => {
    const out = selectCandidates({
        issues: [iss(2116), iss(2117)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [],
        worktreeBranches: ['02116-cachescope-tenant-output-cache-key-omits'],
    });
    assert.deepEqual(out.map(i => i.number), [2117]);
});

test('excludes on raw porcelain refs/heads/ values', () => {
    const out = selectCandidates({
        issues: [iss(2116), iss(2117)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [],
        worktreeBranches: ['refs/heads/02116-slug'],
    });
    assert.deepEqual(out.map(i => i.number), [2117]);
});

test('excludes on the engine-created worktree- branch prefix', () => {
    const out = selectCandidates({
        issues: [iss(2116), iss(2117)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [],
        worktreeBranches: ['worktree-2116-slug'],
    });
    assert.deepEqual(out.map(i => i.number), [2117]);
});

test('excludes on an unpadded branch name', () => {
    const out = selectCandidates({
        issues: [iss(2116), iss(2117)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [],
        worktreeBranches: ['2116-field-value-override-bug'],
    });
    assert.deepEqual(out.map(i => i.number), [2117]);
});

test('excludes on refs/heads/ combined with the worktree- prefix', () => {
    const out = selectCandidates({
        issues: [iss(2116), iss(2117)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [],
        worktreeBranches: ['refs/heads/worktree-2116-slug'],
    });
    assert.deepEqual(out.map(i => i.number), [2117]);
});

test('adjacency: a branch for 21160 does not exclude issue 2116', () => {
    const out = selectCandidates({
        issues: [iss(2116)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [],
        worktreeBranches: ['refs/heads/21160-some-other-issue'],
    });
    assert.deepEqual(out.map(i => i.number), [2116]);
});

test('adjacency: a branch for 2116 does not exclude issue 21160', () => {
    const out = selectCandidates({
        issues: [iss(21160)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [],
        worktreeBranches: ['refs/heads/02116-slug'],
    });
    assert.deepEqual(out.map(i => i.number), [21160]);
});

test('a branch with no numeric prefix excludes nothing', () => {
    const out = selectCandidates({
        issues: [iss(2116), iss(2117)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [],
        worktreeBranches: ['refs/heads/copilot/add-foo', 'refs/heads/master'],
    });
    assert.deepEqual(out.map(i => i.number), [2116, 2117]);
});

test('branchIssueNumber extracts an integer from every live branch form', () => {
    assert.equal(branchIssueNumber('refs/heads/02116-slug'), 2116);
    assert.equal(branchIssueNumber('worktree-2116-slug'), 2116);
    assert.equal(branchIssueNumber('2116-field-value-override-bug'), 2116);
    assert.equal(branchIssueNumber('02116-slug'), 2116);
    assert.equal(branchIssueNumber('refs/heads/worktree-2116-slug'), 2116);
    assert.equal(branchIssueNumber('refs/heads/worktree-1691-salesorder-view-edit'), 1691);
    assert.equal(branchIssueNumber('refs/heads/21160-other'), 21160);
});

test('branchIssueNumber returns null when there is no numeric prefix', () => {
    assert.equal(branchIssueNumber('refs/heads/copilot/add-foo'), null);
    assert.equal(branchIssueNumber('master'), null);
    assert.equal(branchIssueNumber('worktree-dev-manager'), null);
    assert.equal(branchIssueNumber('2116'), null);
    assert.equal(branchIssueNumber(''), null);
    assert.equal(branchIssueNumber(null), null);
    assert.equal(branchIssueNumber(undefined), null);
});

test('excludes issues that already have an assignee', () => {
    const out = selectCandidates({
        issues: [iss(1), assignedTo(2, 'someone')],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
    });
    assert.deepEqual(out.map(i => i.number), [1]);
});

test('an assigned p0 does not outrank an unassigned p2 — it is not a candidate at all', () => {
    const out = selectCandidates({
        issues: [{ ...assignedTo(1, 'someone'), labels: ['priority:p0'] }, iss(2, ['priority:p2'])],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
    });
    assert.deepEqual(out.map(i => i.number), [2]);
});

test('multiple assignees still exclude', () => {
    const out = selectCandidates({
        issues: [assignedTo(1, 'a', 'b')],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
    });
    assert.deepEqual(out.map(i => i.number), []);
});

test('a missing or empty assignees field means unassigned', () => {
    assert.equal(hasAssignee({ number: 1 }), false);
    assert.equal(hasAssignee({ number: 1, assignees: [] }), false);
    assert.equal(hasAssignee({ number: 1, assignees: null }), false);
    assert.equal(hasAssignee(null), false);
    const out = selectCandidates({
        issues: [{ number: 1, title: 'no assignees key', labels: [] }],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
    });
    assert.deepEqual(out.map(i => i.number), [1]);
});

test('hasAssignee reads either gh shape — objects or flattened logins', () => {
    assert.equal(hasAssignee({ assignees: [{ login: 'someone' }] }), true);
    assert.equal(hasAssignee({ assignees: ['someone'] }), true);
});

test('assignedIssues reports exactly what was held back as claimed', () => {
    const issues = [iss(1), assignedTo(2, 'someone'), iss(3), assignedTo(4, 'other')];
    assert.deepEqual(assignedIssues(issues).map(i => i.number), [2, 4]);
    assert.deepEqual(assignedIssues([]).map(i => i.number), []);
    assert.deepEqual(assignedIssues(undefined).map(i => i.number), []);
});

test('applies exclusions and ordering together', () => {
    const out = selectCandidates({
        issues: [iss(10, ['priority:p2']), iss(11, ['priority:p0']), iss(12, ['priority:p0'])],
        openPrIssueNumbers: [11], mergedPrIssueNumbers: [], worktreeBranches: [],
    });
    assert.deepEqual(out.map(i => i.number), [12, 10]);
});

test('default config: one greenfield engine, launched by the core start-issue', () => {
    assert.equal(ENGINE_WORKFLOW, 'factory-core:issue-autopilot');
    assert.equal(workflowFor(iss(1, ['port', 'enhancement'])), 'factory-core:issue-autopilot');
    assert.equal(modeFor(iss(1, ['port'])), 'greenfield');
    assert.equal(routeFor(iss(2, ['enhancement'])), 'factory-core:start-issue');
});

test('default config: branch prefix is the bare issue number', () => {
    assert.equal(branchPrefix(650), '650');
    assert.equal(branchPrefix(12345), '12345');
});

test('parseScopeArgs returns an unscoped result for empty input', () => {
    for (const input of ['', '   ', null, undefined]) {
        const out = parseScopeArgs(input);
        assert.equal(out.kind, null);
        assert.equal(out.epic, null);
        assert.deepEqual(out.issueNumbers, []);
        assert.equal(out.dryRun, false);
        assert.equal(out.error, null);
    }
});

test('parseScopeArgs keeps --dry-run working unscoped', () => {
    const out = parseScopeArgs('--dry-run');
    assert.equal(out.kind, null);
    assert.equal(out.dryRun, true);
    assert.equal(out.error, null);
});

test('parseScopeArgs accepts every --epic form', () => {
    for (const input of ['--epic 1234', '--epic=1234', '--epic #1234', '--epic  1234  ']) {
        const out = parseScopeArgs(input);
        assert.equal(out.error, null, `input: ${input}`);
        assert.equal(out.kind, 'epic');
        assert.equal(out.epic, 1234);
        assert.deepEqual(out.issueNumbers, []);
    }
});

test('parseScopeArgs accepts every --issues form', () => {
    const forms = [
        '--issues 1234, 1235, 9876',
        '--issues 1234,1235,9876',
        '--issues=1234,1235,9876',
        '--issues 1234 1235 9876',
        '--issues #1234, #1235, #9876',
    ];
    for (const input of forms) {
        const out = parseScopeArgs(input);
        assert.equal(out.error, null, `input: ${input}`);
        assert.equal(out.kind, 'issues');
        assert.equal(out.epic, null);
        assert.deepEqual(out.issueNumbers, [1234, 1235, 9876]);
    }
});

test('parseScopeArgs stops --issues at the next flag', () => {
    const out = parseScopeArgs('--issues 1234 1235 --dry-run');
    assert.equal(out.error, null);
    assert.deepEqual(out.issueNumbers, [1234, 1235]);
    assert.equal(out.dryRun, true);
});

test('parseScopeArgs accepts --dry-run before a scope flag', () => {
    const out = parseScopeArgs('--dry-run --epic 2412');
    assert.equal(out.error, null);
    assert.equal(out.kind, 'epic');
    assert.equal(out.epic, 2412);
    assert.equal(out.dryRun, true);
});

test('parseScopeArgs sorts and dedupes issue numbers', () => {
    const out = parseScopeArgs('--issues 9876, 1234, 1234');
    assert.deepEqual(out.issueNumbers, [1234, 9876]);
});

test('parseScopeArgs rejects combining --epic and --issues', () => {
    const out = parseScopeArgs('--epic 1234 --issues 1235');
    assert.match(out.error, /cannot be combined/);
    assert.equal(out.kind, null);
});

test('parseScopeArgs rejects a missing value', () => {
    assert.match(parseScopeArgs('--epic').error, /requires an issue number/);
    assert.match(parseScopeArgs('--epic --dry-run').error, /requires an issue number/);
    assert.match(parseScopeArgs('--issues').error, /at least one issue number/);
    assert.match(parseScopeArgs('--issues --dry-run').error, /at least one issue number/);
});

test('parseScopeArgs rejects a non-numeric value', () => {
    assert.match(parseScopeArgs('--epic abc').error, /not an issue number/);
    assert.match(parseScopeArgs('--issues 1234, abc').error, /not an issue number/);
    assert.match(parseScopeArgs('--epic 0').error, /not an issue number/);
});

test('parseScopeArgs rejects an unrecognized token so a typo cannot run the whole backlog', () => {
    assert.match(parseScopeArgs('--epics 1234').error, /unrecognized argument/);
    assert.match(parseScopeArgs('1234').error, /unrecognized argument/);
});

test('parseScopeArgs defaults title to null', () => {
    assert.equal(parseScopeArgs('').title, null);
    assert.equal(parseScopeArgs('--issues 12').title, null);
});

test('parseScopeArgs accepts every --title form', () => {
    const forms = [
        ['--title e2e', 'e2e'],
        ['--title=fix', 'fix'],
        ['--title (?:test|fix|e2e)', '(?:test|fix|e2e)'],
        ["--title '(?:test|fix|e2e)'", '(?:test|fix|e2e)'],
        ['--title "sales order"', 'sales order'],
        ['--title x{1,3}=y', 'x{1,3}=y'],
    ];
    for (const [input, expected] of forms) {
        const out = parseScopeArgs(input);
        assert.equal(out.error, null, `input: ${input}`);
        assert.equal(out.title, expected, `input: ${input}`);
        assert.equal(out.kind, null);
    }
});

test('parseScopeArgs combines --title with scope and --dry-run', () => {
    const out = parseScopeArgs('--dry-run --title "e2e|fix" --issues 3, 1');
    assert.equal(out.error, null);
    assert.equal(out.title, 'e2e|fix');
    assert.equal(out.kind, 'issues');
    assert.deepEqual(out.issueNumbers, [1, 3]);
    assert.equal(out.dryRun, true);

    const epic = parseScopeArgs('--epic 2412 --title=test');
    assert.equal(epic.kind, 'epic');
    assert.equal(epic.title, 'test');
});

test('parseScopeArgs rejects a bad --title', () => {
    assert.match(parseScopeArgs('--title').error, /requires a pattern/);
    assert.match(parseScopeArgs('--title --dry-run').error, /requires a pattern/);
    assert.match(parseScopeArgs("--title ''").error, /requires a pattern/);
    assert.match(parseScopeArgs('--title (unclosed').error, /invalid regex/);
    assert.match(parseScopeArgs('--title a --title b').error, /more than once/);
});

test('parseScopeArgs parses --no-agent-ready, which requires --title', () => {
    assert.equal(parseScopeArgs('--title e2e').noAgentReady, false);
    const out = parseScopeArgs('--title e2e --no-agent-ready --issues 4');
    assert.equal(out.error, null);
    assert.equal(out.noAgentReady, true);
    assert.equal(out.kind, 'issues');
    assert.match(parseScopeArgs('--no-agent-ready').error, /requires --title/);
    assert.match(parseScopeArgs('--epic 12 --no-agent-ready').error, /requires --title/);
});

test('filterByTitle with requireReady keeps only ready-for-agent matches', () => {
    const issues = [
        { number: 1, title: 'e2e a', labels: ['ready-for-agent'] },
        { number: 2, title: 'e2e b', labels: [] },
        { number: 3, title: 'other', labels: ['ready-for-agent'] },
    ];
    assert.deepEqual(filterByTitle(issues, 'e2e', { requireReady: true }).map((i) => i.number), [1]);
    assert.deepEqual(filterByTitle(issues, 'e2e').map((i) => i.number), [1, 2]);
});

test('filterByTitle matches case-insensitively and keeps all without a pattern', () => {
    const issues = [
        { number: 1, title: 'fix(edi): drop' },
        { number: 2, title: 'E2E coverage for invoices' },
        { number: 3, title: 'feat: vendor credits' },
        { number: 4, title: 'test: pin rejection' },
    ];
    assert.deepEqual(filterByTitle(issues, 'e2e').map((i) => i.number), [2]);
    assert.deepEqual(filterByTitle(issues, 'fix').map((i) => i.number), [1]);
    assert.deepEqual(filterByTitle(issues, '(?:test|fix|e2e)').map((i) => i.number), [1, 2, 4]);
    assert.deepEqual(filterByTitle(issues, null).map((i) => i.number), [1, 2, 3, 4]);
    assert.deepEqual(filterByTitle([{ number: 5 }], 'x'), []);
});

// Verbatim shape of #2062's "Work items" block: the issue number of the first item
// lands on the item's THIRD line, indented.
const EPIC_2062_BODY = [
    '## Work items',
    '',
    '- [ ] **Foundation** (must land first): consolidate the Credits filter fork, add document-type',
    '  allowlist helpers, relocate the SalesOrders gate to the service, document the base-order',
    '  concept. → #2063',
    '- [ ] **#2041 — SalesOrders**: adopt the `AsSalesOrderDocuments()` allowlist (state-agnostic',
    '  `O/D/B/P/V`; exclude C-prefix / debit memos / opening balances / adjustments / returns);',
    '  expose `status` + `?status=`; add full generic parity exposure.',
    '- [ ] **#2040 — Credits**: full generic parity exposure; adopt `AsCreditDocuments()` gate;',
    '  From/To Requested Delivery Date.',
    '- [ ] **#2039 — Invoices**: full generic parity exposure; adopt `AsInvoiceDocuments()` gate',
    '  (exclude debit memos / opening balances; `ar_type=\'I\'`, `status IN (B,P)`); From/To Requested',
    '  Delivery Date.',
    '',
    '## Sequencing',
    'See #2041 for the authoritative discriminator breakdown and #493 for the entity-rename thread.',
].join('\n');

// Verbatim shape of #2371: two children on ONE task-list line, then a prose dependency.
const EPIC_2371_BODY = [
    '## Reports-framework fit (confirm before implementation)',
    '- a GL **Summary** member - source-of-posting grain, #2383,',
    '- a GL **Detail** member - fully granular, #2384.',
    '',
    '## Child stories',
    '- [ ] #2383  - [ ] #2384',
    '',
    'Depends on #2369.',
].join('\n');

// #2412 links children natively; its body uses an ORDERED list, not a task list.
const EPIC_2412_BODY = [
    '## Sequencing',
    '1. #2413 — engine seam + interchange envelope *(foundation; blocks all)*',
    '2. #2414 — outbound control-number tracking *(blocks 810/856/855)*',
].join('\n');

test('collectEpicChildren reads native sub-issues', () => {
    const out = collectEpicChildren({
        epicNumber: 2412,
        subIssues: [{ number: 2413 }, { number: 2414 }, { number: 2415 }],
        body: '',
    });
    assert.deepEqual(out, [2413, 2414, 2415]);
});

test('collectEpicChildren accepts a plain array of numbers as sub-issues', () => {
    const out = collectEpicChildren({ epicNumber: 2412, subIssues: [2414, 2413], body: '' });
    assert.deepEqual(out, [2413, 2414]);
});

test('collectEpicChildren follows an indented continuation line (#2062 Foundation -> #2063)', () => {
    const out = collectEpicChildren({ epicNumber: 2062, subIssues: [], body: EPIC_2062_BODY });
    assert.ok(out.includes(2063), 'the story that must land first was dropped');
    assert.deepEqual(out, [2039, 2040, 2041, 2063]);
});

test('collectEpicChildren ignores prose refs outside task lists (#2062 #493)', () => {
    const out = collectEpicChildren({ epicNumber: 2062, subIssues: [], body: EPIC_2062_BODY });
    assert.ok(!out.includes(493));
});

test('collectEpicChildren takes every ref on one task-list line and ignores the prose dependency', () => {
    const out = collectEpicChildren({ epicNumber: 2371, subIssues: [], body: EPIC_2371_BODY });
    assert.deepEqual(out, [2383, 2384], 'plain bullets and `Depends on #2369` must not contribute');
});

test('collectEpicChildren ignores an ordered list — #2412 relies on its sub-issues instead', () => {
    assert.deepEqual(collectEpicChildren({ epicNumber: 2412, subIssues: [], body: EPIC_2412_BODY }), []);
    assert.deepEqual(
        collectEpicChildren({ epicNumber: 2412, subIssues: [{ number: 2413 }], body: EPIC_2412_BODY }),
        [2413]
    );
});

test('collectEpicChildren unions both sources and dedupes the overlap', () => {
    const out = collectEpicChildren({
        epicNumber: 2062,
        subIssues: [{ number: 2063 }, { number: 9999 }],
        body: EPIC_2062_BODY,
    });
    assert.deepEqual(out, [2039, 2040, 2041, 2063, 9999]);
});

test('collectEpicChildren never returns the epic itself', () => {
    const out = collectEpicChildren({
        epicNumber: 2062,
        subIssues: [{ number: 2062 }],
        body: '- [ ] #2062\n- [ ] #2063',
    });
    assert.deepEqual(out, [2063]);
});

test('collectEpicChildren handles CRLF bodies and missing inputs', () => {
    assert.deepEqual(collectEpicChildren({ epicNumber: 1, subIssues: [], body: '- [ ] #2\r\n- [x] #3' }), [2, 3]);
    assert.deepEqual(collectEpicChildren({ epicNumber: 1, subIssues: null, body: null }), []);
    assert.deepEqual(collectEpicChildren({ epicNumber: 1 }), []);
});

const scopeOf = (numbers, epic = null) => ({
    kind: epic === null ? 'issues' : 'epic',
    epic,
    issueNumbers: numbers,
});

test('scope restricts candidates to the scoped issues', () => {
    const out = selectCandidates({
        issues: [iss(1), iss(2), iss(3)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
        scope: scopeOf([1, 3]),
    });
    assert.deepEqual(out.map(i => i.number), [1, 3]);
});

test('scope never dispatches the epic issue itself', () => {
    const out = selectCandidates({
        issues: [iss(2412), iss(2413)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
        scope: scopeOf([2412, 2413], 2412),
    });
    assert.deepEqual(out.map(i => i.number), [2413]);
});

test('scope excludes closed issues', () => {
    const out = selectCandidates({
        issues: [{ ...iss(1), state: 'closed' }, { ...iss(2), state: 'open' }, iss(3)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
        scope: scopeOf([1, 2, 3]),
    });
    assert.deepEqual(out.map(i => i.number), [2, 3], 'a missing state means open');
});

test('scope holds back issues with an open blocker', () => {
    const out = selectCandidates({
        issues: [iss(2063), iss(2041), iss(2040)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
        scope: scopeOf([2063, 2041, 2040]),
        blockedIssueNumbers: [2041, 2040],
    });
    assert.deepEqual(out.map(i => i.number), [2063], 'Foundation must land before its dependents');
});

test('blockedIssueNumbers is ignored on the unscoped path', () => {
    const out = selectCandidates({
        issues: [iss(1), iss(2)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
        blockedIssueNumbers: [2],
    });
    assert.deepEqual(out.map(i => i.number), [1, 2]);
});

test('scope still honours the assignee exclusion', () => {
    const out = selectCandidates({
        issues: [iss(1), assignedTo(2, 'someone')],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
        scope: scopeOf([1, 2]),
    });
    assert.deepEqual(out.map(i => i.number), [1]);
});

test('scope still honours the worktree, open-PR, and merged-PR exclusions', () => {
    const out = selectCandidates({
        issues: [iss(1), iss(2), iss(3), iss(4)],
        openPrIssueNumbers: [2], mergedPrIssueNumbers: [3],
        worktreeBranches: ['refs/heads/00004-slug'],
        scope: scopeOf([1, 2, 3, 4]),
    });
    assert.deepEqual(out.map(i => i.number), [1]);
});

test('scope preserves priority ordering among survivors', () => {
    const out = selectCandidates({
        issues: [iss(10, ['priority:p2']), iss(11, ['priority:p0']), iss(12, ['priority:p1'])],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
        scope: scopeOf([10, 11, 12]),
    });
    assert.deepEqual(out.map(i => i.number), [11, 12, 10]);
});

test('a null scope leaves selection exactly as it was', () => {
    const args = {
        issues: [iss(1), iss(2)],
        openPrIssueNumbers: [], mergedPrIssueNumbers: [], worktreeBranches: [],
    };
    assert.deepEqual(selectCandidates(args).map(i => i.number), [1, 2]);
    assert.deepEqual(selectCandidates({ ...args, scope: null }).map(i => i.number), [1, 2]);
});

const pr = (number, headRefName) => ({ number, headRefName });

test('filterPrsToScope keeps only PRs whose branch names a scoped issue', () => {
    const prs = [pr(9001, '02413-x12-engine-seam'), pr(9002, '01234-unrelated')];
    const out = filterPrsToScope(prs, scopeOf([2413]));
    assert.deepEqual(out.inScope.map(p => p.number), [9001]);
    assert.deepEqual(out.outOfScope.map(p => p.number), [9002]);
});

test('filterPrsToScope tolerates every branch form the repo produces', () => {
    const prs = [
        pr(1, 'refs/heads/02413-slug'),
        pr(2, 'worktree-2413-slug'),
        pr(3, '2413-unpadded'),
    ];
    const out = filterPrsToScope(prs, scopeOf([2413]));
    assert.deepEqual(out.inScope.map(p => p.number), [1, 2, 3]);
    assert.deepEqual(out.outOfScope, []);
});

test('filterPrsToScope puts a branch with no issue number out of scope', () => {
    const out = filterPrsToScope([pr(7, 'copilot/add-foo')], scopeOf([2413]));
    assert.deepEqual(out.inScope, []);
    assert.deepEqual(out.outOfScope.map(p => p.number), [7], 'must be reported, not silently dropped');
});

test('filterPrsToScope passes everything through when unscoped', () => {
    const prs = [pr(1, 'copilot/add-foo'), pr(2, '02413-slug')];
    const out = filterPrsToScope(prs, null);
    assert.deepEqual(out.inScope.map(p => p.number), [1, 2]);
    assert.deepEqual(out.outOfScope, []);
});

test('ungroomedIssues names the issues dispatched without ready-for-agent', () => {
    const issues = [iss(1, ['ready-for-agent']), iss(2, ['priority:p0']), iss(3)];
    assert.deepEqual(ungroomedIssues(issues).map(i => i.number), [2, 3]);
    assert.deepEqual(ungroomedIssues([]).map(i => i.number), []);
    assert.deepEqual(ungroomedIssues(undefined).map(i => i.number), []);
});

test('ungroomedInScope returns [] for a null scope', () => {
    assert.deepEqual(ungroomedInScope([iss(1), iss(2, ['priority:p0'])], null), []);
});

test('ungroomedInScope returns only scoped candidates lacking ready-for-agent', () => {
    const issues = [iss(1, ['ready-for-agent']), iss(2, ['priority:p0']), iss(3)];
    const out = ungroomedInScope(issues, scopeOf([1, 2, 3]));
    assert.deepEqual(out.map(i => i.number), [2, 3]);
});

test('ungroomedInScope returns [] when issues is missing or undefined', () => {
    assert.deepEqual(ungroomedInScope(undefined, scopeOf([1])), []);
    assert.deepEqual(ungroomedInScope(null, scopeOf([1])), []);
});

const completeArgs = (over = {}) => ({
    scope: scopeOf([10, 11]),
    issueStates: { 10: 'closed', 11: 'closed' },
    mergedPrIssueNumbers: [],
    openPrIssueNumbers: [],
    inFlightIssueNumbers: [],
    ...over,
});

test('isScopeComplete is true when every scoped issue is closed or merged', () => {
    assert.equal(isScopeComplete(completeArgs()), true);
    assert.equal(isScopeComplete(completeArgs({
        issueStates: { 10: 'open', 11: 'closed' },
        mergedPrIssueNumbers: [10],
    })), true);
});

test('isScopeComplete is false while an issue is neither closed nor merged', () => {
    assert.equal(isScopeComplete(completeArgs({ issueStates: { 10: 'open', 11: 'closed' } })), false);
});

test('isScopeComplete is false when a scoped issue is entirely absent from issueStates', () => {
    // Guards the highest-consequence failure mode: a missing entry must not fall through to
    // "must be delivered" and end an autonomous loop early.
    assert.equal(isScopeComplete(completeArgs({ issueStates: { 10: 'closed' } })), false);
});

test('isScopeComplete counts an open PR as delivered — shepherding it is the pipeline\'s job', () => {
    // The dev manager's job ends at "PR opened"; /pr-unblock, /pr-review and /pr-ship carry
    // it from there. Holding the scope open for an open PR would keep this loop heartbeating
    // over work it is no longer allowed to touch.
    assert.equal(isScopeComplete(completeArgs({
        issueStates: { 10: 'open', 11: 'closed' },
        openPrIssueNumbers: [10],
    })), true);
});

test('isScopeComplete is false while a scoped lane is in flight', () => {
    assert.equal(isScopeComplete(completeArgs({ inFlightIssueNumbers: [11] })), false);
});

test('isScopeComplete ignores the epic issue itself', () => {
    assert.equal(isScopeComplete(completeArgs({
        scope: scopeOf([2412, 2413], 2412),
        issueStates: { 2412: 'open', 2413: 'closed' },
    })), true, 'the epic stays open until a human closes it');
});

test('isScopeComplete never stops an unscoped or empty run', () => {
    assert.equal(isScopeComplete(completeArgs({ scope: null })), false);
    assert.equal(isScopeComplete(completeArgs({ scope: scopeOf([]), issueStates: {} })), false);
});

test('blockedInScope returns [] for a null scope', () => {
    assert.deepEqual(blockedInScope([2041], null), []);
});

test('blockedInScope drops numbers outside scope.issueNumbers and keeps the ones inside', () => {
    const out = blockedInScope([2041, 9999], scopeOf([2063, 2041, 2040]));
    assert.deepEqual(out, [2041]);
});

test('blockedInScope returns [] when blockedIssueNumbers is missing or undefined', () => {
    assert.deepEqual(blockedInScope(undefined, scopeOf([2041])), []);
    assert.deepEqual(blockedInScope(null, scopeOf([2041])), []);
});
