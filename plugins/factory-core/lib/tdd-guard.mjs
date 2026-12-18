// Test-first guard: given the parsed tasks.md structure, find production-code tasks
// that are not preceded by a test task. Pure and deterministic — no Date/Math.random,
// so a verified copy can be inlined into the Workflow engines.

const TEST_PATH = /(^|\/)tests?\//i;

/** True when a repo-relative path belongs to a test project. */
export function isTestPath(p) {
    return TEST_PATH.test(String(p || ''));
}

/** True when a path is production code we require tests for. */
function isProductionPath(p) {
    const s = String(p || '');
    if (!s) return false;
    return !isTestPath(s);
}

/**
 * Walk tasks in authored order. A production task is satisfied if any task at or before
 * its position touches a test path.
 * @param {Array<{title: string, tasks: Array<{id: string, files: string[]}>}>} taskPhases
 * @returns {Array<{id: string, files: string[]}>} offending tasks, in order
 */
export function findUntestedCodeTasks(taskPhases) {
    const flat = [];
    for (const tp of taskPhases || []) {
        for (const t of tp.tasks || []) flat.push(t);
    }

    const offenders = [];
    let seenTest = false;
    for (const t of flat) {
        const files = (t.files || []).map(String);
        if (files.some(isTestPath)) seenTest = true;
        const prod = files.filter(isProductionPath);
        if (prod.length && !seenTest) offenders.push({ id: t.id, files: prod });
    }
    return offenders;
}
