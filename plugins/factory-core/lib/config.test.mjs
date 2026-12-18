import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULTS, deepMerge, loadConfig, routeForLabels } from './config.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function writeConfig(obj) {
    const dir = mkdtempSync(join(tmpdir(), 'factory-cfg-'));
    const file = join(dir, 'config.json');
    writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj));
    return file;
}

const PORT_REPO = {
    defaultBranch: 'master',
    branchIssuePad: 5,
    dispatch: {
        workflow: 'issue-autopilot',
        mode: 'auto',
        launcher: 'start-issue',
        routes: [{ label: 'port', workflow: 'issue-autopilot', mode: 'port', launcher: 'start-issue --port' }],
    },
};

test('deepMerge overrides leaves, keeps unspecified defaults, replaces arrays, skips $keys', () => {
    const out = deepMerge(DEFAULTS, { $schema: 'x', labels: { ready: 'go', priorities: ['p0'] } });
    assert.equal(out.labels.ready, 'go');
    assert.equal(out.labels.pipeline, 'dev-manager');
    assert.deepEqual(out.labels.priorities, ['p0']);
    assert.equal(out.$schema, undefined);
});

test('loadConfig: no file means defaults, with a concrete base branch', () => {
    const cfg = loadConfig({ env: { FACTORY_CONFIG: 'none' } });
    assert.equal(cfg.defaultBranch, 'main');
    assert.equal(cfg.dispatch.workflow, 'factory-core:issue-autopilot');
    assert.equal(cfg.board.number, null);
    assert.equal(cfg.source, null);
});

test('loadConfig: reads and merges the file FACTORY_CONFIG names', () => {
    const cfg = loadConfig({ env: { FACTORY_CONFIG: writeConfig(PORT_REPO) } });
    assert.equal(cfg.defaultBranch, 'master');
    assert.equal(cfg.labels.ready, 'ready-for-agent');
    assert.equal(cfg.dispatch.models, 'opus-sonnet');
});

test('loadConfig: invalid JSON fails loudly rather than silently using defaults', () => {
    assert.throws(() => loadConfig({ env: { FACTORY_CONFIG: writeConfig('{ nope') } }), /not valid JSON/);
});

test('routeForLabels: first matching route wins; unmatched issues take the default', () => {
    const cfg = deepMerge(DEFAULTS, PORT_REPO);
    assert.deepEqual(routeForLabels(cfg, ['port', 'bug']),
        { workflow: 'issue-autopilot', mode: 'port', launcher: 'start-issue --port' });
    assert.deepEqual(routeForLabels(cfg, ['bug']),
        { workflow: 'issue-autopilot', mode: 'auto', launcher: 'start-issue' });
    assert.deepEqual(routeForLabels(cfg, undefined),
        { workflow: 'issue-autopilot', mode: 'auto', launcher: 'start-issue' });
});

test('a repo config reaches the selection module (pad, route, mode)', () => {
    const src = `import('${join(here, 'dev-manager-select.mjs')}').then(m => console.log(JSON.stringify({
        pad: m.branchPrefix(650), port: m.modeFor({ labels: ['port'] }), auto: m.modeFor({ labels: [] }),
        launcher: m.routeFor({ labels: ['port'] }) })))`;
    const out = execFileSync(process.execPath, ['-e', src], {
        env: { ...process.env, NODE_TEST_CONTEXT: '', FACTORY_CONFIG: writeConfig(PORT_REPO) }, encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(out), { pad: '00650', port: 'port', auto: 'auto', launcher: 'start-issue --port' });
});
