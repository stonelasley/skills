import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runEngine, dryRunTrace, agentSuperset, ENGINE_PATH } from './dry-run-harness.mjs';
import { findUntestedCodeTasks } from './tdd-guard.mjs';

const dry = (extra = {}) => runEngine({ issue: 42, title: 'Add widget export', dryRun: true, ...extra });

test('requires an issue', async () => {
    await assert.rejects(() => runEngine({ dryRun: true }), /args\.issue .* is required/);
});

test('refuses non-greenfield modes and points at dispatch.routes', async () => {
    await assert.rejects(() => dry({ mode: 'port' }), /dispatch\.routes/);
    const { result } = await dry({ mode: 'greenfield' });
    assert.equal(result.status, 'completed');
});

test('full dry run: five phases, non-draft PR, default naming', async () => {
    const { result, phases } = await dry();
    assert.deepEqual(phases, ['Bootstrap', 'Specify-and-plan', 'Implement', 'Code-review', 'Wrap-up']);
    assert.equal(result.status, 'completed');
    assert.equal(result.prIsDraft, false);
    assert.equal(result.branch, '42-add-widget-export');
    assert.equal(result.worktree, '.claude/worktrees/42-add-widget-export');
});

test('config: branch pad, worktree dir and specs dir come from args.config', async () => {
    const { result } = await dry({ config: { branchIssuePad: 5, worktreeDir: 'wt', specsDir: 'docs/specs' } });
    assert.equal(result.branch, '00042-add-widget-export');
    assert.equal(result.worktree, 'wt/42-add-widget-export');
    assert.match(result.featureDir, /docs\/specs\/00042-add-widget-export$/);
});

test('clarify gate halts with needs-input, then resumes past it', async () => {
    const gated = await dry({ _dryClarifyNeedsInput: true });
    assert.equal(gated.result.status, 'needs-input');
    assert.equal(gated.result.questions[0].id, 'C1');
    assert.ok(!dryRunTrace(gated.logs).some((t) => t.startsWith('Implement')));
    const resumed = await dry({ _dryClarifyNeedsInput: true, clarifyAnswers: [{ id: 'C1', question: 'q', answer: 'A' }] });
    assert.equal(resumed.result.status, 'completed');
    assert.equal(resumed.result.autoAnsweredClarifications[0].answer, 'A');
});

test('blocking review findings are fixed then the loop exits clean', async () => {
    const { result, logs } = await dry({ _dryReviewBlocking: true });
    assert.equal(result.reviewIterations, 2);
    assert.equal(result.prIsDraft, false);
    assert.ok(dryRunTrace(logs).includes('Code-review :: review-fix-1'));
    assert.equal(result.skippedFindings.length, 0);
});

test('persistent blocking findings cap at 4 passes and ship a draft', async () => {
    const { result } = await dry({ _dryReviewPersist: true });
    assert.equal(result.reviewIterations, 4);
    assert.equal(result.prIsDraft, true);
    assert.equal(result.residualFindings.length, 1);
});

test('build failure ends the run at Implement', async () => {
    const { result, phases } = await dry({ _dryBuildFail: true });
    assert.equal(result.status, 'failed');
    assert.equal(result.phase, 'Implement');
    assert.ok(!phases.includes('Code-review'));
});

test('wrap-up test failure and bootstrap failure are reported as failed', async () => {
    assert.equal((await dry({ _dryWrapFail: true })).result.phase, 'Wrap-up');
    assert.equal((await dry({ _dryBootstrapFail: true })).result.phase, 'Bootstrap');
});

test('a dead agent fails its phase instead of throwing', async () => {
    const { result } = await runEngine({ issue: 7, title: 't' }, {
        onAgent: (p, o) => (o.label === 'implement' ? null : agentSuperset()),
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.phase, 'Implement');
    assert.match(result.context, /returned no result/);
});

test('prompts use configured base branch, commands, checks and rubric', async () => {
    const config = {
        defaultBranch: 'develop', labels: { pipeline: 'bot-owned' },
        commands: { build: 'npm run build', test: 'npm test -- --run', format: 'npm run format' },
        review: { rubric: 'docs/review.md', checks: ['node scripts/parity.mjs'] },
        bootstrap: { steps: ['run `npm ci`'] },
    };
    const { agentCalls, result } = await runEngine({ issue: 7, title: 't', config }, { onAgent: () => agentSuperset() });
    assert.equal(result.status, 'completed');
    const byLabel = Object.fromEntries(agentCalls.map((c) => [c.opts.label, c.prompt]));
    assert.match(byLabel['bootstrap-worktree'], /origin\/develop/);
    assert.match(byLabel['bootstrap-worktree'], /run `npm ci`/);
    assert.match(byLabel.implement, /`npm run build`/);
    assert.match(byLabel.implement, /`npm test -- --run`/);
    assert.match(byLabel['code-review-1'], /origin\/develop\.\.\.HEAD/);
    assert.match(byLabel['code-review-1'], /node scripts\/parity\.mjs/);
    assert.match(byLabel['code-review-1'], /docs\/review\.md/);
    assert.match(byLabel['wrap-up'], /`npm run format`/);
    assert.match(byLabel['wrap-up'], /bot-owned/);
    const all = agentCalls.map((c) => c.prompt).join('\n');
    assert.doesNotMatch(all, /\bmaster\b|dotnet|speckit|legacy\//);
});

test('speckit planner routes planning and implement through /speckit.*', async () => {
    const { agentCalls } = await runEngine({ issue: 7, title: 't', config: { planner: 'speckit' } }, { onAgent: () => agentSuperset() });
    const byLabel = Object.fromEntries(agentCalls.map((c) => [c.opts.label, c.prompt]));
    assert.match(byLabel['specify-and-plan'], /\/speckit\.specify/);
    assert.match(byLabel.implement, /\/speckit\.implement/);
    assert.match(byLabel['bootstrap-worktree'], /--detach/);
});

test('test-first violations are logged and flagged in the PR body', async () => {
    const { logs } = await dry({ _dryUntested: true });
    assert.ok(logs.some((l) => l.startsWith('TEST-FIRST WARNING: 1')));
});

test('the inlined tdd-guard copy matches lib/tdd-guard.mjs', async () => {
    const src = await readFile(ENGINE_PATH, 'utf8');
    const start = src.indexOf('const TEST_PATH');
    const end = src.indexOf('// ---- end inlined helpers ----');
    const inlined = new Function(`${src.slice(start, end)}; return findUntestedCodeTasks;`)();
    const phases = [
        { tasks: [{ id: 'T1', files: ['src/a.ts'] }, { id: 'T2', files: ['tests/a.test.ts'] }, { id: 'T3', files: ['src/b.ts'] }] },
        { tasks: [{ id: 'T4', files: [] }, { id: 'T5', files: ['test/x.js', 'lib/y.js'] }] },
    ];
    assert.deepEqual(inlined(phases), findUntestedCodeTasks(phases));
});

test('wrap-up runs fullTest when configured and reports unverified parts', async () => {
    const config = { commands: { test: 'npm test', fullTest: 'npm run ci' } };
    const { agentCalls, result } = await runEngine({ issue: 8, title: 't', config },
        { onAgent: (p, o) => (o.label === 'wrap-up' ? { ...agentSuperset(), unverified: 'e2e: no API' } : agentSuperset()) });
    const wrap = agentCalls.find((c) => c.opts.label === 'wrap-up').prompt;
    assert.match(wrap, /`npm run ci`/);
    assert.match(wrap, /Not verified locally/);
    assert.equal(result.unverified, 'e2e: no API');
    const { agentCalls: noFull } = await runEngine({ issue: 8, title: 't', config: { commands: { test: 'npm test' } } }, { onAgent: () => agentSuperset() });
    assert.doesNotMatch(noFull.find((c) => c.opts.label === 'wrap-up').prompt, /Not verified locally/);
});

test('prompts use REST, not GraphQL-backed gh porcelain or EnterWorktree', async () => {
    const { agentCalls } = await runEngine({ issue: 9, title: 't' }, { onAgent: () => agentSuperset() });
    const all = agentCalls.map((c) => c.prompt).join('\n');
    assert.doesNotMatch(all, /gh (pr|issue) (create|view)/);
    assert.doesNotMatch(all, /FIRST tool call is EnterWorktree/);
    assert.match(all, /gh api -X POST repos\/\{owner\}\/\{repo\}\/pulls/);
});

test('planner formats its artifacts; review floors vacuous tests at HIGH', async () => {
    const config = { commands: { format: 'npm run format' } };
    const { agentCalls } = await runEngine({ issue: 10, title: 't', config }, { onAgent: () => agentSuperset() });
    const byLabel = Object.fromEntries(agentCalls.map((c) => [c.opts.label, c.prompt]));
    assert.match(byLabel['specify-and-plan'], /Format the artifacts with `npm run format`/);
    assert.match(byLabel['code-review-1'], /SEVERITY FLOOR[^\n]*still pass with the feature removed/);
});
