import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findUntestedCodeTasks, isTestPath } from './tdd-guard.mjs';

test('classifies test paths', () => {
    assert.equal(isTestPath('tests/FreshApi.Application.Tests/Foo.cs'), true);
    assert.equal(isTestPath('tests/E2E/BarTests.cs'), true);
    assert.equal(isTestPath('src/FreshApi.Application/Orders/GetOrderHandler.cs'), false);
    assert.equal(isTestPath('src/FreshApi.Web/Controllers/OrderController.cs'), false);
});

test('production task with a preceding test task is allowed', () => {
    const phases = [
        { title: 'Phase 1: Tests', tasks: [
            { id: 'T001', text: 'add handler tests `tests/App.Tests/GetOrderTests.cs`',
              parallel: false, files: ['tests/App.Tests/GetOrderTests.cs'] } ] },
        { title: 'Phase 2: Core', tasks: [
            { id: 'T002', text: 'add handler `src/App/GetOrderHandler.cs`',
              parallel: false, files: ['src/App/GetOrderHandler.cs'] } ] },
    ];
    assert.deepEqual(findUntestedCodeTasks(phases), []);
});

test('production task with no test task anywhere is flagged', () => {
    const phases = [
        { title: 'Phase 1: Core', tasks: [
            { id: 'T001', text: 'add handler `src/App/GetOrderHandler.cs`',
              parallel: false, files: ['src/App/GetOrderHandler.cs'] } ] },
    ];
    assert.deepEqual(findUntestedCodeTasks(phases), [
        { id: 'T001', files: ['src/App/GetOrderHandler.cs'] },
    ]);
});

test('production task whose test task comes AFTER it is flagged (order matters)', () => {
    const phases = [
        { title: 'Phase 1: Core', tasks: [
            { id: 'T001', text: 'add handler `src/App/GetOrderHandler.cs`',
              parallel: false, files: ['src/App/GetOrderHandler.cs'] } ] },
        { title: 'Phase 2: Tests', tasks: [
            { id: 'T002', text: 'add tests `tests/App.Tests/GetOrderTests.cs`',
              parallel: false, files: ['tests/App.Tests/GetOrderTests.cs'] } ] },
    ];
    assert.deepEqual(findUntestedCodeTasks(phases), [
        { id: 'T001', files: ['src/App/GetOrderHandler.cs'] },
    ]);
});

test('test-only plan is allowed', () => {
    const phases = [
        { title: 'Phase 1: Tests', tasks: [
            { id: 'T001', text: 'add e2e coverage `tests/E2E/WarehouseTests.cs`',
              parallel: false, files: ['tests/E2E/WarehouseTests.cs'] } ] },
    ];
    assert.deepEqual(findUntestedCodeTasks(phases), []);
});

test('tasks with no file paths are ignored (docs, chores)', () => {
    const phases = [
        { title: 'Phase 1: Setup', tasks: [
            { id: 'T001', text: 'update the README', parallel: false, files: [] } ] },
    ];
    assert.deepEqual(findUntestedCodeTasks(phases), []);
});

test('a test task in the same phase but earlier counts as preceding', () => {
    const phases = [
        { title: 'Phase 1: Core', tasks: [
            { id: 'T001', text: 'tests `tests/App.Tests/T.cs`', parallel: false, files: ['tests/App.Tests/T.cs'] },
            { id: 'T002', text: 'impl `src/App/T.cs`', parallel: false, files: ['src/App/T.cs'] } ] },
    ];
    assert.deepEqual(findUntestedCodeTasks(phases), []);
});
