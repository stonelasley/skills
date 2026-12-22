// factory-core issue-autopilot: drive one GitHub issue to a PR.
// Bootstrap → Specify-and-plan (the only gate) → Implement → Code-review loop → Wrap-up.
// Self-contained: Workflow scripts cannot import. Repo specifics arrive as `args.config`, the
// output of `node <plugin>/lib/config.mjs`; every launcher passes it.
export const meta = {
    name: 'issue-autopilot',
    description: 'Autonomously drive a GitHub issue through spec, plan, implement, review and PR',
    whenToUse: 'Invoked by /factory-core:start-issue or /factory-core:dev-manager. Not run directly.',
    phases: [
        { title: 'Bootstrap' },
        { title: 'Specify-and-plan' },
        { title: 'Implement' },
        { title: 'Code-review' },
        { title: 'Wrap-up' },
    ],
};

// ---- inlined pure helpers ----
// Deterministic slug from an issue title (no Date/Math.random — those break resume).
function deriveSlug(title) {
    return String(title || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .split('-')
        .slice(0, 6)
        .join('-')
        || 'feature';
}
function parseTasksMd(text) {
    const lines = String(text || '').split('\n');
    const phases = [];
    let current = null;
    for (const line of lines) {
        const phaseMatch = line.match(/^##\s+(.*\S)\s*$/);
        if (phaseMatch) { current = { title: phaseMatch[1], tasks: [] }; phases.push(current); continue; }
        const taskMatch = line.match(/^- \[([ xX])\]\s+(T\d+)\s+(.*)$/);
        if (taskMatch && current) {
            const rest = taskMatch[3].trimEnd();
            current.tasks.push({
                id: taskMatch[2], text: rest,
                parallel: /\[P\]/.test(rest),
                files: [...rest.matchAll(/`([^`]+)`/g)].map(m => m[1]),
                done: taskMatch[1] !== ' ',
            });
        }
    }
    return phases;
}
// Verified copy of lib/tdd-guard.mjs — keep both in sync.
const TEST_PATH = /(^|\/)tests?\//i;
function isTestPath(p) {
    return TEST_PATH.test(String(p || ''));
}
function findUntestedCodeTasks(taskPhases) {
    const flat = [];
    for (const tp of taskPhases || []) {
        for (const t of tp.tasks || []) flat.push(t);
    }
    const offenders = [];
    let seenTest = false;
    for (const t of flat) {
        const files = (t.files || []).map(String);
        if (files.some(isTestPath)) seenTest = true;
        const prod = files.filter((x) => String(x || '') && !isTestPath(x));
        if (prod.length && !seenTest) offenders.push({ id: t.id, files: prod });
    }
    return offenders;
}
// ---- end inlined helpers ----

// Verified copy of lib/pr-pipeline.mjs AUTOPILOT_MARKER: the PR pipeline adopts PRs carrying it.
const AUTOPILOT_MARKER = '<!-- issue-autopilot -->';

const DRY_TASKS_MD = [
    '## Phase 1: Tests',
    '- [ ] T001 test `tests/a.test.ts`',
    '',
    '## Phase 2: Core',
    '- [ ] T002 [P] m1 `src/m1.ts`',
    '- [ ] T003 [P] m2 `src/m2.ts`',
    '',
].join('\n');

// The Workflow tool may deliver `args` as a JSON string.
let parsedArgs = args;
if (typeof parsedArgs === 'string') {
    try { parsedArgs = JSON.parse(parsedArgs); } catch { /* bare issue number */ }
}
const A = (parsedArgs && typeof parsedArgs === 'object') ? parsedArgs : {};
const issue = typeof parsedArgs === 'object' && parsedArgs ? parsedArgs.issue : parsedArgs;
const title = A.title || '';
const dryRun = !!A.dryRun;
if (!issue) throw new Error('issue-autopilot: args.issue (GitHub issue number) is required');
if (A.mode && A.mode !== 'greenfield') {
    throw new Error(`issue-autopilot: factory-core runs the greenfield route only (got mode ${JSON.stringify(A.mode)}); `
        + `route other modes to a repo workflow via dispatch.routes in .factory/config.json`);
}
const mode = 'greenfield';

// ── config (args.config = merged .factory/config.json) ──────────────────────────
const CFG = A.config && typeof A.config === 'object' ? A.config : {};
if (!A.config && !dryRun) {
    log('issue-autopilot: no args.config — using built-in defaults (base branch main, commands inferred)');
}
const BASE = CFG.defaultBranch || 'main';
const PIPELINE_LABEL = (CFG.labels && CFG.labels.pipeline) || 'dev-manager';
const PLANNER = CFG.planner === 'speckit' ? 'speckit' : 'builtin';
const SPECS_DIR = CFG.specsDir || 'specs';
const PAD = Number.isInteger(CFG.branchIssuePad) ? CFG.branchIssuePad : 0;
const CMD = CFG.commands || {};
const REVIEW = CFG.review || {};
const BOOT = CFG.bootstrap || {};

const slug = deriveSlug(title);
const issueTag = String(issue).padStart(PAD, '0');
const BRANCH = `${issueTag}-${slug}`;
const WORKTREE = `${CFG.worktreeDir || '.claude/worktrees'}/${issue}-${slug}`;
const MAX_REVIEW_ITERS = 4;

// "Run <cmd>" when configured, else tell the agent where to find the repo's own command.
function cmd(kind, fallback) {
    return CMD[kind]
        ? `\`${CMD[kind]}\``
        : `the repo's ${kind} command (${fallback}; check CLAUDE.md, README and package/build files)`;
}

// ── gate answers: three historical keys, one pool ───────────────────────────────
function answerList(value) { return Array.isArray(value) ? value : []; }
function dedupeById(list) {
    const seen = new Set();
    return list.filter((a) => { const k = String(a && a.id); if (seen.has(k)) return false; seen.add(k); return true; });
}
const priorAnswers = dedupeById([
    ...answerList(A.clarifyAnswers), ...answerList(A.analyzeAnswers), ...answerList(A.clarifications),
]);
// Once answers come back the gate narrows: re-asking manufactured new questions forever (#2043).
const isGateResume = priorAnswers.length > 0;

// ── per-phase model routing ─────────────────────────────────────────────────────
const MODEL_PRESETS = {
    'fable-opus': { Bootstrap: 'opus', 'Specify-and-plan': 'fable', Implement: 'opus', 'Code-review': 'fable', 'Wrap-up': 'opus' },
    'opus-sonnet': { Bootstrap: 'sonnet', 'Specify-and-plan': 'opus', Implement: 'sonnet', 'Code-review': 'opus', 'Wrap-up': 'sonnet' },
};
const DEFAULT_MODELS_PRESET = 'opus-sonnet';
const modelsArg = A.models || (CFG.dispatch && CFG.dispatch.models) || DEFAULT_MODELS_PRESET;
if (modelsArg !== 'none' && !MODEL_PRESETS[modelsArg]) {
    log(`issue-autopilot: unknown models preset "${modelsArg}" — falling back to ${DEFAULT_MODELS_PRESET}`);
}
const PHASE_MODEL = modelsArg === 'none' ? null : (MODEL_PRESETS[modelsArg] || MODEL_PRESETS[DEFAULT_MODELS_PRESET]);
function modelFor(phaseName, override) {
    return PHASE_MODEL ? (override || PHASE_MODEL[phaseName]) : undefined;
}

async function act(label, phaseName, prompt, opts = {}) {
    if (dryRun) {
        log(`[dry-run] ${phaseName} :: ${label}`);
        return (opts.stub !== undefined) ? opts.stub : { dryRun: true, label };
    }
    return agent(prompt, { label, phase: phaseName, schema: opts.schema, agentType: opts.agentType || 'general-purpose', model: modelFor(phaseName, opts.model), effort: opts.effort });
}

function inWorktree(body) {
    return `Your working directory for this task is the git worktree at \`${WORKTREE}\` `
        + `(relative to the repo root). Do NOT call EnterWorktree: it refuses an engine-made worktree. `
        + `Prefix non-git commands with \`cd "${WORKTREE}" && \` and run git as `
        + `\`git -C "${WORKTREE}" <subcommand>\`, one git command per call — never \`cd … && git\`, which prompts and stalls the run. `
        + `Use worktree-relative or absolute paths for all file reads/edits — never touch files outside the worktree. `
        + `For GitHub use \`gh api\` (REST) only; \`gh issue\`/\`gh pr\` subcommands need GraphQL, which some environments block.\n\n`
        + body;
}

// agent() resolves to null when a subagent dies; every site checks and fails the run (#2226).
function died(result) { return result === null || result === undefined; }
function deathContext(label) {
    return `Agent "${label}" returned no result: the subagent died on a terminal API error after retries, `
        + `or was skipped mid-run. Completed phases are cached — re-run with resumeFromRunId to replay them.`;
}
function fail(phaseName, context, extra = {}) {
    return {
        status: 'failed', phase: phaseName, context, worktree: WORKTREE, mode,
        branch: null, featureDir: null,
        autoAnsweredClarifications: [], autoResolvedAnalysis: [],
        residualFindings: [], skippedFindings: [],
        ...extra,
    };
}

let assignee = '';

// ===== Bootstrap =====
async function bootstrapWorktree() {
    phase('Bootstrap');
    // speckit creates its own feature branch during planning; builtin cuts it here.
    const worktreeStep = PLANNER === 'speckit'
        ? `3. \`git worktree add --detach "${WORKTREE}" origin/${BASE}\` — a DETACHED worktree at ${BASE}'s tip; the speckit feature branch is created inside it during planning.\n`
        : `3. \`git worktree add -b ${BRANCH} "${WORKTREE}" origin/${BASE}\`. If branch \`${BRANCH}\` already exists, use \`git worktree add "${WORKTREE}" ${BRANCH}\` instead.\n`;
    const extra = (BOOT.steps || []).map((s, i) => `${5 + i}. In the worktree: ${s}\n`).join('');
    const bootstrap = await act('bootstrap-worktree', 'Bootstrap',
        `Create an isolated git worktree for GitHub issue #${issue}.\n`
        + `Run these from the repo root:\n`
        + `1. \`git worktree list\` — if a worktree at \`${WORKTREE}\` already exists, do NOT recreate it (idempotent resume); skip to step 4.\n`
        + `2. \`git fetch origin --prune\` (ignore failure if no remote).\n`
        + worktreeStep
        + `4. Assign issue #${issue} to the authenticated GitHub user (idempotent):\n`
        + `   \`login=$(gh api user --jq .login) && echo "{\\"assignees\\":[\\"$login\\"]}" | gh api -X POST repos/{owner}/{repo}/issues/${issue}/assignees --input - --jq '[.assignees[].login]'\`\n`
        + `   Report \`assignee\` as that login if the printed list contains it, otherwise "". A failure here does not stop the run.\n`
        + extra
        + `Return JSON: { "created": <bool>, "worktree": "${WORKTREE}", "ready": <bool: every step above succeeded except assignment>, "assignee": "<login or empty>" }.`,
        { schema: {
            type: 'object', required: ['worktree', 'ready'],
            properties: { created: { type: 'boolean' }, worktree: { type: 'string' }, ready: { type: 'boolean' }, assignee: { type: 'string' } },
        }, stub: { created: true, worktree: WORKTREE, ready: !A._dryBootstrapFail, assignee: 'demo-user' },
          model: 'haiku', effort: 'low' });
    if (died(bootstrap)) return fail('Bootstrap', deathContext('bootstrap-worktree'));
    if (bootstrap.ready === false) return fail('Bootstrap', `worktree ${WORKTREE} could not be prepared`);
    assignee = bootstrap.assignee || '';
    if (!assignee) log(`Bootstrap: could not assign issue #${issue} — the PR pipeline will retry on adoption`);
    return null;
}

// ===== Specify-and-plan: one gated agent writes spec, plan and tasks =====
async function specifyAndPlan() {
    phase('Specify-and-plan');
    const PLAN_SCHEMA = {
        type: 'object',
        required: ['branch', 'specFile', 'featureDir', 'answered', 'needsInput', 'tasksMd'],
        properties: {
            branch: { type: 'string' }, specFile: { type: 'string' }, featureDir: { type: 'string' },
            answered: { type: 'array', items: { type: 'object', required: ['id', 'question', 'answer', 'rationale'],
                properties: { id: { type: 'string' }, question: { type: 'string' }, answer: { type: 'string' }, rationale: { type: 'string' } } } },
            needsInput: { type: 'array', items: { type: 'object', required: ['id', 'question', 'options'],
                properties: { id: { type: 'string' }, question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } } } },
            selfCheck: { type: 'array', items: { type: 'object', required: ['finding', 'resolution'],
                properties: { finding: { type: 'string' }, resolution: { type: 'string' } } } },
            tasksMd: { type: 'string' },
        },
    };

    const askedNote = priorAnswers.length
        ? `Questions ALREADY answered by the user — apply each to the artifacts and treat as settled. If a `
            + `candidate you find is substantively one of these, even reworded or under a different id, `
            + `it is answered: apply it, do not defer it again.\n`
            + priorAnswers.map(c => `- (${c.id}) ${c.question} → ${c.answer}`).join('\n') + '\n\n'
        : '';

    const featureDir = `${SPECS_DIR}/${BRANCH}`;
    const specStep = PLANNER === 'speckit'
        ? `SPEC. Fetch the issue, then hand off to \`/speckit.specify --yes\`, letting it run `
            + `\`.specify/scripts/bash/create-new-feature.sh --json --number ${issue} --short-name "${slug}"\` from inside THIS worktree. `
            + `IDEMPOTENCY: if a branch matching \`*${issueTag}*\` and its specs/ directory already exist, check it out and edit the existing spec.md in place; never create a second branch or feature directory for one issue.`
        : `SPEC. Fetch the issue and its comments (\`gh api repos/{owner}/{repo}/issues/${issue}\` and \`.../issues/${issue}/comments\`), read the code the issue touches, then write `
            + `\`${featureDir}/spec.md\` on branch \`${BRANCH}\` (already checked out). Sections: Summary; User scenarios; `
            + `Functional requirements (numbered FR-001…, each testable); Edge cases; Assumptions; Out of scope; Clarifications. `
            + `If spec.md already exists (a gate resume), edit it in place.`;
    const clarifyScope = isGateResume
        ? `spec.md has already had a clarification pass. Do NOT re-scan it end to end: examine only the sections you change to apply the answers above, and any contradiction they introduce.\n`
        : `Scan the spec for ambiguity and coverage gaps (max 5 candidate questions).\n`;
    const deferralBar = isGateResume
        ? `- LOW confidence (defer): ONLY if a wrong answer would break the build, leak data across users or tenants, ship an insecure default, or corrupt stored data. Everything else: pick the most defensible option, apply it, record it under "answered", note residual risk in Assumptions.\n`
        : `- LOW confidence (defer): it materially affects scope, security, the data model or acceptance tests AND no single defensible default exists. Add it to "needsInput" with 2-5 concrete options; do not write a guess into the spec.\n`;
    const planStep = PLANNER === 'speckit'
        ? `PLAN. Execute \`/speckit.plan\` for this branch.`
        : `PLAN. Write \`${featureDir}/plan.md\`: approach, files to add/change, data/contract changes, test strategy, risks. Follow the repo's CLAUDE.md and existing patterns.`;
    const tasksStep = (PLANNER === 'speckit' ? `TASKS. Execute \`/speckit.tasks\` for this branch. ` : `TASKS. Write \`${featureDir}/tasks.md\`. `)
        + `Format: phase headings (\`## Phase ...\`), task lines (\`- [ ] T### ...\`), \`[P]\` on parallel-safe tasks, backtick-quoted file paths.\n`
        + `TEST-FIRST IS MANDATORY: every task that creates or edits a production file must have a test task covering it BEFORE it in authored order. Re-read tasks.md and reorder until this holds.\n`
        + `Return the FULL raw text of tasks.md as \`tasksMd\`.`;

    const steps = [
        specStep + `\nDo NOT ask the user anything in this step; record informed guesses under Assumptions.`,
        `CLARIFY (the run's only gate). ` + clarifyScope
            + `Do NOT prompt the user. For each candidate:\n`
            + `- HIGH confidence (answer it yourself): one defensible default exists, supported by the issue, the spec or codebase convention. Apply it to the spec and record it under "answered".\n`
            + deferralBar
            + `Batch every deferral into one needsInput array. Write applied answers into the spec's Clarifications section.\n`
            + `**If needsInput is non-empty, STOP HERE** and return spec, answered[] and needsInput[]; the plan would be built on a spec about to change.`,
        planStep,
        tasksStep,
        `SELF-CHECK. Re-read spec.md, plan.md and tasks.md together: every requirement covered by a task, no task inventing scope, no plan/tasks contradiction. Fix disagreements yourself and record each under "selfCheck" as { finding, resolution }. Add nothing to needsInput here.`,
    ];

    const planned = await act('specify-and-plan', 'Specify-and-plan',
        inWorktree(askedNote
            + `Produce the planning artifacts for GitHub issue #${issue} — spec.md, plan.md and tasks.md — in this one task. Work through the steps in order.\n\n`
            + steps.map((s, i) => `STEP ${i + 1} — ${s}`).join('\n\n') + `\n\n`
            + `Format the artifacts with ${cmd('format', 'the formatter, if the repo has one')} (CI often format-checks docs too), `
            + `then commit them on the branch (\`git add ${SPECS_DIR}\` then \`git commit\`). Do not push.\n`
            + `Return branch, the absolute specFile path, featureDir, answered[], needsInput[], selfCheck[], tasksMd.`),
        { schema: PLAN_SCHEMA,
          stub: {
              branch: BRANCH, specFile: `${WORKTREE}/${featureDir}/spec.md`, featureDir: `${WORKTREE}/${featureDir}`,
              answered: [], selfCheck: [], tasksMd: A._dryUntested ? '## Phase 1\n- [ ] T001 code `src/a.ts`\n' : DRY_TASKS_MD,
              needsInput: (A._dryClarifyNeedsInput && priorAnswers.length === 0)
                  ? [{ id: 'C1', question: 'Scope of the feature?', options: ['A', 'B'] }] : [],
          } });
    if (died(planned)) return { ok: false, result: fail('Specify-and-plan', deathContext('specify-and-plan')) };

    const pending = (planned.needsInput || []).filter(q => !priorAnswers.some(p => p.id === q.id));
    if (pending.length < (planned.needsInput || []).length) {
        log(`Specify-and-plan: dropped ${(planned.needsInput || []).length - pending.length} already-answered question(s)`);
    }
    if (pending.length > 0) {
        return { ok: false, result: {
            status: 'needs-input', gate: 'clarify', questions: pending,
            branch: planned.branch, featureDir: planned.featureDir, worktree: WORKTREE, mode,
            autoAnsweredClarifications: planned.answered || [],
        } };
    }
    const untested = findUntestedCodeTasks(parseTasksMd(planned.tasksMd));
    if (untested.length) {
        log(`TEST-FIRST WARNING: ${untested.length} production task(s) with no preceding test task: ${untested.map(u => u.id).join(', ')}`);
    }
    return {
        ok: true, branch: planned.branch, featureDir: planned.featureDir, untested,
        autoAnsweredClarifications: [...priorAnswers, ...(planned.answered || []).filter(a => !priorAnswers.some(p => p.id === a.id))],
        autoResolvedAnalysis: planned.selfCheck || [],
    };
}

// ===== Code-review loop: review → fix until zero Critical/High, capped =====
async function reviewLoop(ctx) {
    phase('Code-review');
    const REVIEW_SCHEMA = {
        type: 'object', required: ['findings', 'changedPaths'],
        properties: {
            findings: { type: 'array', items: { type: 'object', required: ['severity', 'file', 'issue', 'recommendation'],
                properties: { severity: { type: 'string', enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] },
                    file: { type: 'string' }, line: { type: 'string' }, issue: { type: 'string' }, recommendation: { type: 'string' } } } },
            changedPaths: { type: 'array', items: { type: 'string' } },
        },
    };
    const findingKey = (f) => `${f.severity}|${f.file}|${(f.issue || '').slice(0, 60)}`;
    const checks = (REVIEW.checks || []).map((c) =>
        `- \`${c}\` — if it exits non-zero, report its failure as one CRITICAL finding.\n`).join('');
    const rubric = REVIEW.rubric
        ? `Review against the rubric in \`${REVIEW.rubric}\` — read it first.\n`
        : `Review for correctness bugs, missing tests, security issues, and violations of the repo's CLAUDE.md conventions.\n`;

    let iteration = 0;
    let residualFindings = [];
    let skippedFindings = [];
    let changedPaths = [];
    const declined = [];

    while (true) {
        iteration += 1;
        const declinedNote = declined.length
            ? `Already assessed as false positives or out of scope — do NOT re-report:\n`
                + declined.map(d => `- ${d.severity} ${d.file}: ${d.issue}`).join('\n') + '\n\n'
            : '';
        const review = await act(`code-review-${iteration}`, 'Code-review',
            inWorktree(declinedNote
                + `FIRST, run \`git diff --name-only origin/${BASE}...HEAD\` and return the output verbatim as \`changedPaths\`.\n`
                + (checks ? `THEN run each of these deterministic checks:\n${checks}` : '')
                + `THEN review \`git diff origin/${BASE}...HEAD\` yourself. ` + rubric
                + `Do NOT invoke the \`/code-review\` command: it forks an agent into the session's own checkout, not this worktree.\n`
                + `SEVERITY FLOOR: a test that would still pass with the feature removed or broken (vacuous assertion, negative check on a value that may be absent, `
                + `mocked-away subject) is HIGH, never LOW — it ships unverified behaviour.\n`
                + `READ-ONLY — change no files. Return every finding as JSON with severity, file, line, issue, recommendation.`),
            { schema: REVIEW_SCHEMA, stub: {
                findings: A._dryReviewPersist
                    ? [{ severity: 'HIGH', file: 'src/a.ts', line: '10', issue: 'persistent', recommendation: 'fix it' }]
                    : (A._dryReviewBlocking && iteration === 1)
                        ? [{ severity: 'HIGH', file: 'src/a.ts', line: '10', issue: 'blocking', recommendation: 'fix it' },
                           { severity: 'LOW', file: 'src/a.ts', line: '20', issue: 'nit', recommendation: 'tidy' }]
                        : [],
                changedPaths: ['src/a.ts'] } });
        if (died(review)) return { failed: fail('Code-review', deathContext(`code-review-${iteration}`), { ...ctx, skippedFindings }) };

        changedPaths = review.changedPaths || [];
        const findings = review.findings || [];
        const blocking = findings.filter(f => ['CRITICAL', 'HIGH'].includes(f.severity));
        log(`Code-review pass ${iteration}: ${blocking.length} Critical/High, ${findings.length} total`);

        if (blocking.length === 0) {
            skippedFindings = [...skippedFindings,
                ...findings.filter(f => ['MEDIUM', 'LOW'].includes(f.severity)).map(f => ({ ...f, skipReason: `${f.severity} severity — not auto-fixed` }))];
            residualFindings = [];
            break;
        }
        if (iteration >= MAX_REVIEW_ITERS) { residualFindings = blocking; break; }

        const fix = await act(`review-fix-${iteration}`, 'Code-review',
            inWorktree(`Address these Critical/High code-review findings, following the repo's CLAUDE.md, then build with ${cmd('build', 'build the touched projects')}:\n`
                + blocking.map((f, i) => `${i + 1}. [${f.severity}] ${f.file}${f.line ? ':' + f.line : ''} — ${f.issue}. Recommendation: ${f.recommendation}`).join('\n') + '\n\n'
                + `For a genuine false positive or out-of-scope finding, change nothing and list it under "declined" with a reason.\n`
                + `Commit any change on this branch (\`git add -A\`, \`git commit\`) — the next pass diffs origin/${BASE}...HEAD. Do not push.\n`
                + `Return { "declined": [{ "file": "...", "issue": "...", "reason": "..." }] }.`),
            { model: 'opus',
              schema: { type: 'object', required: ['declined'], properties: { declined: { type: 'array', items: {
                  type: 'object', required: ['file', 'issue', 'reason'],
                  properties: { file: { type: 'string' }, issue: { type: 'string' }, reason: { type: 'string' } } } } } },
              stub: { declined: A._dryReviewDecline ? blocking.map(f => ({ file: f.file, issue: f.issue, reason: 'false positive' })) : [] } });
        if (died(fix)) {
            return { failed: fail('Code-review', deathContext(`review-fix-${iteration}`), { ...ctx, residualFindings: blocking, skippedFindings }) };
        }
        for (const d of (fix.declined || [])) {
            const src = blocking.find(f => f.file === d.file && (f.issue || '').startsWith((d.issue || '').slice(0, 20)))
                || { severity: 'HIGH', file: d.file, issue: d.issue };
            const entry = { severity: src.severity, file: d.file, issue: d.issue, reason: d.reason };
            if (!declined.some(x => findingKey(x) === findingKey({ ...entry, issue: src.issue }))) declined.push(entry);
            skippedFindings.push({ ...src, skipReason: `declined by fixer: ${d.reason}` });
        }
    }
    return { failed: null, iteration, residualFindings, skippedFindings, changedPaths };
}

// ===== pipeline =====
async function run() {
    const planning = await specifyAndPlan();
    if (!planning.ok) return planning.result;
    const { branch, featureDir, autoAnsweredClarifications, autoResolvedAnalysis } = planning;
    const ctx = { branch, featureDir, autoAnsweredClarifications, autoResolvedAnalysis };

    phase('Implement');
    const implStep = PLANNER === 'speckit'
        ? `Execute \`/speckit.implement --yes\` for the current branch (non-interactive: never wait for a user response). `
        : `Implement every task in \`${featureDir}/tasks.md\` in authored order, writing each test before the code it covers, and mark each task [X] when done. `;
    const impl = await act('implement', 'Implement',
        inWorktree(implStep
            + `Follow the repo's CLAUDE.md conventions.\n`
            + `THEN build with ${cmd('build', 'the full build')} and run ${cmd('test', 'the unit test suite')}; report both.\n`
            + `FINALLY, if both pass, commit on this branch (\`git add -A\`, \`git commit\` with a conventional-commit message). `
            + `Code-review diffs origin/${BASE}...HEAD, so uncommitted work would be reviewed as an empty diff. Do not push.\n`
            + `Return { "ok": <bool>, "buildOk": <bool>, "testsOk": <bool>, "note": "<first errors if anything failed>" }.`),
        { schema: { type: 'object', required: ['ok', 'buildOk'],
            properties: { ok: { type: 'boolean' }, buildOk: { type: 'boolean' }, testsOk: { type: 'boolean' }, note: { type: 'string' } } },
          stub: { ok: true, buildOk: !A._dryBuildFail, testsOk: true } });
    if (died(impl)) return fail('Implement', deathContext('implement'), ctx);
    if (impl.buildOk === false || impl.ok === false || impl.testsOk === false) {
        const what = impl.buildOk === false ? 'Build failed' : impl.testsOk === false ? 'Tests failed' : 'Implement failed';
        return fail('Implement', `${what}:\n${impl.note || ''}`, ctx);
    }

    const reviewed = await reviewLoop(ctx);
    if (reviewed.failed) return reviewed.failed;
    const { iteration, residualFindings, skippedFindings } = reviewed;
    const prShouldBeDraft = residualFindings.length > 0;

    phase('Wrap-up');
    const decisionsBlock = autoAnsweredClarifications.length
        ? `\n<details>\n<summary><b>Decisions made without asking (${autoAnsweredClarifications.length})</b> — worth a skim; `
            + `disagreeing with one is a review comment, not a blocker.</summary>\n\n`
            + autoAnsweredClarifications.map(c => `- **${c.question}**\n  ${c.answer}`).join('\n') + `\n</details>\n`
        : '';
    const flagsBlock = [
        prShouldBeDraft
            ? `> ⚠️ **Unresolved Critical/High code-review findings (${residualFindings.length}):** `
                + residualFindings.map(f => `${f.severity} ${f.file} — ${f.issue}`).join('; ')
            : '',
        planning.untested.length ? `> ⚠️ **Test-first:** tasks ${planning.untested.map(u => u.id).join(', ')} had no preceding test task.` : '',
        skippedFindings.length ? `> ℹ️ **Code-review findings not auto-fixed:** ${skippedFindings.length} (Medium/Low or declined)` : '',
        decisionsBlock,
        AUTOPILOT_MARKER,
    ].filter(Boolean).join('\n');

    const wrap = await act('wrap-up', 'Wrap-up',
        inWorktree(`Ship branch \`${branch}\` as a PR closing issue #${issue}. Never wait for a user response.\n`
            + `1. Format with ${cmd('format', 'the formatter, if the repo has one')}; commit any changes.\n`
            + `2. Run ${cmd('test', 'the unit test suite')}. If it fails, STOP and return ok=false with the failing test names — do not push or open a PR.\n`
            + (CMD.fullTest
                ? `   Then run the full suite \`${CMD.fullTest}\`. Fix what fails because of this change. A part that cannot run here (missing service, network, container) `
                    + `or fails for reasons outside this change does NOT stop the PR: record it in \`unverified\` and add a line \`> ⚠️ **Not verified locally:** <what, why>\` to the PR body just above the flags block.\n`
                : '')
            + `3. \`git push -u origin ${branch}\`.\n`
            + `4. Open the PR against \`${BASE}\` via REST: \`gh api -X POST repos/{owner}/{repo}/pulls -f base=${BASE} -f head=${branch} -f title=<title> -F body=@<body-file>${prShouldBeDraft ? ' -F draft=true' : ''} --jq '.number,.html_url'\`. Use the repo's PR template if one exists `
            + `(\`.github/pull_request_template.md\` or \`.github/PULL_REQUEST_TEMPLATE/\`). The body says "Closes #${issue}", summarises the change and its tests, `
            + `and ends with this block verbatim:\n${flagsBlock}\n`
            + `5. Label the PR so the PR pipeline owns it: \`echo '{"labels":["${PIPELINE_LABEL}"]}' | gh api -X POST repos/{owner}/{repo}/issues/<prNumber>/labels --input - --jq '[.[].name]'\`. `
            + `Report \`labelled\` true only if the printed list contains "${PIPELINE_LABEL}".\n`
            + `The earlier phases already committed, so a clean tree with commits ahead of ${BASE} is expected.\n`
            + `Return { "ok": <bool>, "prUrl": "<url or empty>", "labelled": <bool>, "testFailures": "<names if any>", "unverified": "<full-suite parts not verified, and why; empty if all ran>" }.`),
        { schema: { type: 'object', required: ['ok'],
            properties: { ok: { type: 'boolean' }, prUrl: { type: 'string' }, labelled: { type: 'boolean' }, testFailures: { type: 'string' }, unverified: { type: 'string' } } },
          stub: A._dryWrapFail
              ? { ok: false, testFailures: 'demo.test.ts' }
              : { ok: true, prUrl: `https://github.com/example/repo/pull/${issue}`, labelled: !A._dryUnlabelled } });
    const after = { ...ctx, residualFindings, skippedFindings };
    if (died(wrap)) return fail('Wrap-up', deathContext('wrap-up'), after);
    if (!wrap.ok) return fail('Wrap-up', `Tests failed in wrap-up:\n${wrap.testFailures || ''}`, after);

    const labelled = wrap.labelled === true;
    if (!labelled) log(`Wrap-up: PR ${wrap.prUrl || '(no url)'} was not labelled ${PIPELINE_LABEL} — the PR pipeline will adopt it by marker`);
    return {
        status: 'completed', mode,
        prUrl: wrap.prUrl, prIsDraft: prShouldBeDraft, labelled, assignee, unverified: wrap.unverified || '',
        branch, featureDir, worktree: WORKTREE,
        reviewIterations: iteration, residualFindings, skippedFindings,
        autoAnsweredClarifications, autoResolvedAnalysis,
    };
}

log(`issue-autopilot (${PLANNER} planner): issue #${issue}${dryRun ? ' (dry-run)' : ''} → worktree ${WORKTREE}`);
const bootstrapFailure = await bootstrapWorktree();
if (bootstrapFailure) return bootstrapFailure;
return await run();
