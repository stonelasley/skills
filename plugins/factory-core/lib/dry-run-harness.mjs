// Runs workflows/issue-autopilot.js under Node with mocked Workflow-runtime globals
// (agent/parallel/pipeline/phase/log/args/budget/workflow) so control flow is testable with node --test.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const here = dirname(fileURLToPath(import.meta.url));
export const ENGINE_PATH = resolve(here, '..', 'workflows', 'issue-autopilot.js');

export async function runEngine(testArgs, opts = {}) {
    let src = await readFile(ENGINE_PATH, 'utf8');
    src = src.replace(/^\s*export\s+const\s+meta\b/m, 'const meta');
    const logs = [];
    const phases = [];
    const agentCalls = [];
    const log = (m) => { logs.push(String(m)); };
    const phase = (t) => { phases.push(String(t)); };
    const agent = async (prompt, o = {}) => {
        agentCalls.push({ prompt, opts: o });
        if (opts.onAgent) return opts.onAgent(prompt, o);
        throw new Error(`harness: real agent() was called (label=${o.label}); dry-run should stub all agents`);
    };
    const parallel = (thunks) => Promise.all(thunks.map((t) => Promise.resolve().then(t).catch(() => null)));
    const pipeline = async () => { throw new Error('harness: pipeline() not used by this engine'); };
    const budget = { total: null, spent: () => 0, remaining: () => Infinity };
    const workflow = async () => { throw new Error('harness: nested workflow() not supported'); };
    const fn = new AsyncFunction('args', 'agent', 'parallel', 'pipeline', 'phase', 'log', 'budget', 'workflow', src);
    const result = await fn(testArgs, agent, parallel, pipeline, phase, log, budget, workflow);
    return { result, logs, phases, agentCalls };
}

export function dryRunTrace(logs) {
    return logs.filter((l) => l.startsWith('[dry-run] ')).map((l) => l.slice('[dry-run] '.length));
}

/** One object satisfying every phase schema, for non-dry runs that assert on prompt text. */
export function agentSuperset() {
    return {
        created: true, worktree: 'wt', ready: true, assignee: 'u',
        branch: 'b', specFile: 's', featureDir: 'f', answered: [], needsInput: [], selfCheck: [],
        tasksMd: '## P\n- [ ] T001 t `tests/a.test.ts`\n',
        ok: true, buildOk: true, testsOk: true,
        findings: [], changedPaths: [], declined: [],
        prUrl: 'https://github.com/example/repo/pull/1', labelled: true,
    };
}
