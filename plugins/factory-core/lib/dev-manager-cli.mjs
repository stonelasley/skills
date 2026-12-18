#!/usr/bin/env node
// Thin argv/stdin -> stdout-JSON wrapper so /dev-manager gets deterministic decisions
// without reimplementing any of them in prose.
//
// NOTE: the tick no longer calls this. `dev-manager-tick.mjs` (#2525) collects preflight and
// assess in one command and calls the same pure functions directly, which removed the three
// hand-assembled stdin payloads this wrapper existed to receive. Kept as a manual/debug entry
// point for exercising one decision in isolation.
//
// Three modes:
//
//   node dev-manager-cli.mjs --parse-args '<raw $ARGUMENTS>'
//     -> {"kind":...,"epic":...,"issueNumbers":[...],"dryRun":bool,"title":null|"<regex>","error":null|"..."}
//
//   node dev-manager-cli.mjs --epic-children <epicNumber>   (stdin: {subIssues, body})
//     -> {"children":[N,...]}
//
//   node dev-manager-cli.mjs                                 (stdin: selection input)
//     -> {"candidates":[{"number":N,"title":"...","route":"start-issue|port-issue"}],
//         "assigned":[{"number":N,"title":"..."}],
//         "blocked":[N,...],"ungroomed":[N,...],
//         "scopedPrs":[...],"outOfScopePrs":[...],"scopeComplete":bool}
//
// `assigned` lists issues held back because a human claimed them. `ungroomed` lists
// candidates dispatched without `ready-for-agent` — a scope flag bypasses that gate, and
// the bypass is reported rather than hidden. `blocked` lists scoped issues held back by an
// open dependency.

import {
    selectCandidates,
    routeFor,
    assignedIssues,
    parseScopeArgs,
    collectEpicChildren,
    filterPrsToScope,
    ungroomedInScope,
    isScopeComplete,
    blockedInScope,
} from './dev-manager-select.mjs';

const write = (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');

const argv = process.argv.slice(2);

if (argv[0] === '--parse-args') {
    write(parseScopeArgs(argv.slice(1).join(' ')));
} else {
    readStdin().then((raw) => {
        try {
            const input = JSON.parse(raw || '{}');
            if (argv[0] === '--epic-children') {
                write({
                    children: collectEpicChildren({
                        epicNumber: Number.parseInt(argv[1], 10),
                        subIssues: input.subIssues || [],
                        body: input.body || '',
                    }),
                });
                return;
            }
            write(select(input));
        } catch (err) {
            write({
                error: String((err && err.message) || err),
                candidates: [], assigned: [], blocked: [], ungroomed: [],
                scopedPrs: [], outOfScopePrs: [], scopeComplete: false,
                children: [],
            });
            process.exitCode = 1;
        }
    });
}

function select(input) {
    const issues = input.issues || [];
    const scope = input.scope || null;
    const blockedIssueNumbers = input.blockedIssueNumbers || [];

    const selected = selectCandidates({
        issues,
        openPrIssueNumbers: input.openPrIssueNumbers || [],
        mergedPrIssueNumbers: input.mergedPrIssueNumbers || [],
        worktreeBranches: input.worktreeBranches || [],
        scope,
        blockedIssueNumbers,
    });
    const { inScope, outOfScope } = filterPrsToScope(input.prs || [], scope);

    return {
        candidates: selected.map((i) => ({ number: i.number, title: i.title, route: routeFor(i) })),
        assigned: assignedIssues(issues).map((i) => ({ number: i.number, title: i.title })),
        blocked: blockedInScope(blockedIssueNumbers, scope),
        ungroomed: ungroomedInScope(selected, scope).map((i) => i.number),
        scopedPrs: inScope,
        outOfScopePrs: outOfScope,
        scopeComplete: isScopeComplete({
            scope,
            issueStates: input.issueStates || {},
            mergedPrIssueNumbers: input.mergedPrIssueNumbers || [],
            openScopedPrCount: input.openScopedPrCount || 0,
            inFlightIssueNumbers: input.inFlightIssueNumbers || [],
        }),
    };
}

function readStdin() {
    return new Promise((resolve) => {
        let raw = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (c) => { raw += c; });
        process.stdin.on('end', () => resolve(raw));
    });
}
