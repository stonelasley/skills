// Per-repo factory configuration: `<repo root>/.factory/config.json`, deep-merged over DEFAULTS.
// FACTORY_CONFIG=<path> overrides the location; FACTORY_CONFIG=none forces defaults (default under node --test).

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULTS = Object.freeze({
    // null = detect from origin/HEAD, falling back to 'main'.
    defaultBranch: null,
    // Zero-pad width for `<issue>-<slug>` branch names; 0 = no padding.
    branchIssuePad: 0,
    labels: {
        ready: 'ready-for-agent',
        pipeline: 'dev-manager',
        reviewedOk: 'reviewed-ok',
        needsWork: 'needs-work',
        risk: 'RISK',
        hotfix: 'hotfix',
        priorities: ['priority:p0', 'priority:p1', 'priority:p2'],
    },
    // GitHub Projects v2 board. number null = no board moves.
    board: {
        owner: null,
        ownerType: 'organization',
        number: null,
        statusField: 'Status',
        reviewStatus: 'In review',
        qaStatus: 'QA',
        doneStatus: 'Done',
    },
    // How /dev-manager launches an issue. First route whose label the issue carries wins.
    dispatch: {
        workflow: 'factory-core:issue-autopilot',
        mode: 'greenfield',
        launcher: 'factory-core:start-issue',
        models: 'opus-sonnet',
        routes: [],
    },
    // Shell commands agents run. null = infer from the repo's CLAUDE.md / README.
    commands: {
        build: null,
        test: null,
        // Full suite /pr-review runs on the merge before an ok verdict; null = commands.test.
        fullTest: null,
        format: null,
        lint: null,
        startApp: null,
    },
    // Extra instructions for the engine's Bootstrap agent, run inside the new worktree.
    bootstrap: { steps: [] },
    // Engine review pass: optional rubric file and deterministic checks that must exit 0.
    review: { rubric: null, checks: [] },
    // 'builtin' = the engine writes spec.md / plan.md / tasks.md itself; 'speckit' = /speckit.* commands.
    planner: 'builtin',
    specsDir: 'specs',
    worktreeDir: '.claude/worktrees',
});

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, over) {
    if (!isPlainObject(over)) return over === undefined ? base : over;
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) {
        if (k.startsWith('$')) continue;
        out[k] = isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
    }
    return out;
}

function sh(cmd, args, cwd) {
    try {
        return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
        return '';
    }
}

export function repoRoot(cwd = process.cwd()) {
    return sh('git', ['rev-parse', '--show-toplevel'], cwd) || cwd;
}

export function detectDefaultBranch(cwd = process.cwd()) {
    const ref = sh('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], cwd);
    return ref ? ref.replace(/^origin\//, '') : 'main';
}

export function loadConfig({ cwd = process.cwd(), env = process.env } = {}) {
    // Under `node --test` the repo's own config must not leak into assertions.
    const override = env.FACTORY_CONFIG || (env.NODE_TEST_CONTEXT ? 'none' : undefined);
    let file = null;
    if (override === 'none') file = null;
    else if (override) file = override;
    else file = join(repoRoot(cwd), '.factory', 'config.json');

    let user = {};
    if (file && existsSync(file)) {
        try {
            user = JSON.parse(readFileSync(file, 'utf8'));
        } catch (e) {
            throw new Error(`factory config ${file} is not valid JSON: ${e.message}`);
        }
    }
    const cfg = deepMerge(DEFAULTS, user);
    if (!cfg.defaultBranch) cfg.defaultBranch = override === 'none' ? 'main' : detectDefaultBranch(cwd);
    cfg.source = file && existsSync(file) ? file : null;
    return cfg;
}

/** Route for an issue: the first `dispatch.routes` entry whose label it carries, else the default. */
export function routeForLabels(cfg, labels) {
    const set = new Set(labels || []);
    const d = cfg.dispatch;
    const hit = (d.routes || []).find((r) => r && set.has(r.label));
    return {
        workflow: (hit && hit.workflow) || d.workflow,
        mode: (hit && hit.mode) || d.mode,
        launcher: (hit && hit.launcher) || d.launcher,
    };
}

export const CONFIG = loadConfig();

// Run directly: print the merged config (commands and workflows read it this way).
if (import.meta.url === `file://${process.argv[1]}`) {
    process.stdout.write(JSON.stringify(CONFIG, null, 2) + '\n');
}
