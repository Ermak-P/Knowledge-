import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';

const target = 'Calc.Tests.Add';
const esc = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
function trx(root, options = {}) {
  const name = options.name ?? target;
  const message = options.message ?? 'Expected 4, but found 3.';
  const stack = options.stack ?? [
    'at FluentAssertions.Execution.AssertionScope.FailWith(String message)',
    'at FluentAssertions.Numeric.NumericAssertions.Be(Int32 expected)',
    'at Calc.Tests.Add() in ' + join(root, 'tests/CalcTests.cs') + ':line 12'
  ].join('\n');
  const outcome = options.outcome ?? 'Failed';
  const failed = outcome === 'Failed' ? 1 : 0;
  const passed = outcome === 'Passed' ? 1 : 0;
  const source = esc(join(root, 'tests/bin/Debug/net10.0/Calc.Tests.dll'));
  return '<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">' +
    '<TestDefinitions><UnitTest id="one" storage="' + source + '"><TestMethod className="Calc.Tests" name="Add" codeBase="' + source +
    '" adapterTypeName="executor://xunit/VsTestRunner3/netcore/"/></UnitTest></TestDefinitions>' +
    '<Results><UnitTestResult testId="one" testName="' + esc(name) + '" outcome="' + outcome +
    '"><Output><ErrorInfo><Message>' + esc(message) + '</Message><StackTrace>' + esc(stack) +
    '</StackTrace></ErrorInfo></Output></UnitTestResult></Results>' +
    '<ResultSummary outcome="' + (failed ? 'Failed' : 'Completed') + '"><Counters total="1" executed="1" passed="' + passed +
    '" failed="' + failed + '" error="0" timeout="0" aborted="0" notRunnable="0" disconnected="0" inProgress="0" pending="0" notExecuted="0"/>' +
    (options.runInfo ?? '') + '</ResultSummary></TestRun>';
}
function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'red-validator-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['.tdd', 'tests', 'src']) mkdirSync(join(root, dir));
  for (const path of ['tests/Calc.Tests.csproj', 'tests/CalcTests.cs', 'src/Calc.cs']) writeFileSync(join(root, path), '');
  const write = (file, value) => writeFileSync(join(root, file), JSON.stringify(value));
  write('.tdd/state.json', { enabled: true, current: options.phase ?? 'red' });
  write('.tdd/rules.json', { testCommands: ['dotnet test "tests/Calc.Tests.csproj" --configuration Debug --framework net10.0 --disable-build-servers'], timeoutSeconds: 30 });
  write('.tdd-red-validator.json', { testProject: 'tests/Calc.Tests.csproj', framework: 'net10.0',
    expectedTests: [target], testFiles: ['tests/CalcTests.cs'], productionFiles: ['src/Calc.cs'] });
  const calls = [], dirs = [];
  const handlers = {}; let guard, advances = 0;
  const subprocess = {
    spawn(spec) {
      calls.push(spec);
      if (options.spawnError) throw Error('ENOENT: dotnet');
      const isTest = spec.argv[1] === 'test';
      if (isTest) {
        const dir = spec.argv[spec.argv.indexOf('--results-directory') + 1];
        dirs.push(dir);
        if (!options.noTrx) writeFileSync(join(dir, 'validator.trx'), options.xml?.(root) ?? trx(root));
        options.onTest?.(spec, root);
      }
      return {
        done: Promise.resolve({ exitCode: isTest ? options.testExit ?? 1 : options.buildExit ?? 0, signal: options.killed ? 'SIGTERM' : null }),
        terminate() {},
        waitForExit: async () => !options.survivor,
        collected: { stdout: { readFrom: () => ({ text: 'fixture output' }) } }
      };
    }
  };
  apply({ on(event, fn) { handlers[event] = fn; }, tools: { guard(fn) { guard = fn; } }, subprocess,
    sessions: { get: () => ({ header: { cwd: root } }) } });
  const invoke = async (overrides = {}, next = async () => ({ kind: 'allow' })) => {
    const exec = { name: 'next_tdd_phase', agent: { session: { header: { cwd: root } } }, signal: new AbortController().signal, ...overrides };
    const decision = await handlers['tools/pre-execute'](exec, next);
    if (decision.kind !== 'allow') return decision;
    const denial = guard(exec);
    if (denial) return { kind: 'deny', reason: denial };
    return handlers['tools/execute'](exec, async () => { advances++; return { kind: 'allow' }; });
  };
  return { root, write, calls, dirs, invoke, guard, advances: () => advances };
}
test('real RED: build succeeds, actual expected assertion fails, upstream is delegated exactly once', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.invoke(), { kind: 'allow' });
  assert.equal(f.advances(), 1);
  assert.deepEqual(f.calls.map(c => c.argv.slice(0, 2)), [['dotnet', 'build'], ['dotnet', 'test']]);
  assert.ok(f.calls[1].argv.includes('--no-build'));
  assert.ok(f.calls[1].argv.includes('--no-restore'));
  assert.ok(!existsSync(f.dirs[0]));
  assert.deepEqual(await f.invoke(), { kind: 'allow' });
  assert.notEqual(f.dirs[0], f.dirs[1]);
});
test('NotImplementedException needs a production throw site and target test caller', async t => {
  const f = fixture(t, { xml: root => trx(root, {
    message: 'Test method Calc.Tests.Add threw exception:\nSystem.NotImplementedException : stub',
    stack: 'at Calc.Add() in ' + join(root, 'src/Calc.cs') + ':line 2\nat Calc.Tests.Add() in ' + join(root, 'tests/CalcTests.cs') + ':line 12'
  }) });
  assert.equal((await f.invoke()).kind, 'allow');
});
test('xUnit v3 failure RunInfo is not a separate infra failure', async t => {
  const f = fixture(t, { xml: root => trx(root, { runInfo: '<RunInfos><RunInfo outcome="Error"><Text>[xUnit.net 00:00:00.12]     Calc.Tests.Add [FAIL]</Text></RunInfo></RunInfos>' }) });
  assert.equal((await f.invoke()).kind, 'allow');
});
test('parameterized display name with XML entities is resolved exactly', async t => {
  const name = 'Calc.Tests.Add(value: "a & b")';
  const f = fixture(t, { xml: root => trx(root, { name, runInfo: '<RunInfos><RunInfo outcome="Error"><Text>[xUnit.net 00:00:00.12]     ' + esc(name) + ' [FAIL]</Text></RunInfo></RunInfos>' }) });
  const config = JSON.parse(readFileSync(join(f.root, '.tdd-red-validator.json')));
  f.write('.tdd-red-validator.json', { ...config, expectedTests: [name] });
  assert.equal((await f.invoke()).kind, 'allow');
});
const denied = [
  ['compile or restore failure', { buildExit: 1 }, /Build\/restore failed/],
  ['missing dotnet', { spawnError: true }, /ENOENT/],
  ['missing fresh TRX', { noTrx: true }, /fresh VSTest/],
  ['crashed process', { killed: true }, /killed or crashed/],
  ['unsettled process range', { survivor: true }, /did not settle/],
  ['exit zero with failures', { testExit: 0 }, /contradicts/],
  ['other nonzero exit', { testExit: 2 }, /Unexpected dotnet/],
  ['all tests pass in RED', { testExit: 0, xml: root => trx(root, { outcome: 'Passed' }) }, /exactly the expected/],
  ['no tests', { xml: root => trx(root).replace(/<UnitTestResult[\s\S]*?<\/UnitTestResult>/, '').replace('total="1" executed="1"', 'total="0" executed="0"') }, /zero tests/],
  ['skipped test', { xml: root => trx(root, { outcome: 'NotExecuted' }) }, /skipped/],
  ['wrong assertion cause', { xml: root => trx(root, { message: 'System.InvalidOperationException: configuration missing' }) }, /unexpected exception/],
  ['test fake NotImplemented', { xml: root => trx(root, { message: 'System.NotImplementedException: stub', stack: 'at Calc.Tests.Add() in ' + join(root, 'tests/CalcTests.cs') + ':line 12' }) }, /outside the configured/],
  ['assertion in setup', { xml: root => trx(root, { stack: 'at FluentAssertions.Execution.AssertionScope.FailWith()\nat Calc.Tests.Setup() in ' + join(root, 'tests/CalcTests.cs') + ':line 2\nat Calc.Tests.Add() in ' + join(root, 'tests/CalcTests.cs') + ':line 12' }) }, /not a supported/],
  ['unrelated failure', { xml: root => trx(root).replaceAll('Calc.Tests.Add', 'Calc.Tests.Other').replace('name="Add"', 'name="Other"') }, /Target test missing/],
  ['TRX run error', { xml: root => trx(root, { runInfo: '<RunInfos><RunInfo outcome="Error"><Text>testhost crashed</Text></RunInfo></RunInfos>' }) }, /run-level infrastructure/],
  ['TRX aborted counter', { xml: root => trx(root).replace('aborted="0"', 'aborted="1"') }, /aborted/],
  ['duplicate test identity', { xml: root => trx(root).replace(/(<UnitTestResult[\s\S]*?<\/UnitTestResult>)/, '$1$1') }, /duplicate/],
  ['malformed TRX', { xml: () => '<TestRun>' }, /unsafe TRX XML/],
  ['DTD TRX', { xml: root => '<!DOCTYPE TestRun [<!ENTITY x "x">]>' + trx(root) }, /unsafe TRX XML/],
  ['GREEN test failure', { phase: 'green' }, /GREEN requires/],
];
for (const [label, opts, reason] of denied) test('denies ' + label, async t => {
  const f = fixture(t, opts);
  const decision = await f.invoke();
  assert.equal(decision.kind, 'deny');
  assert.match(decision.reason, reason);
  assert.equal(f.advances(), 0);
  assert.ok(f.dirs.every(dir => !existsSync(dir)));
  if (opts.buildExit) assert.equal(f.calls.length, 1);
});
test('GREEN requires target inventory and successful actual tests', async t => {
  const f = fixture(t, { phase: 'green', testExit: 0, xml: root => trx(root, { outcome: 'Passed' }) });
  assert.equal((await f.invoke()).kind, 'allow');
});
test('unrelated tools are untouched and state is mandatory', async t => {
  const f = fixture(t);
  assert.equal((await f.invoke({ name: 'read' })).kind, 'allow');
  assert.equal(f.calls.length, 0);
  f.write('.tdd/state.json', {});
  assert.equal((await f.invoke()).kind, 'deny');
  assert.equal(f.calls.length, 0);
});
test('disabled state, mismatched commands and absent config all fail closed', async t => {
  const f = fixture(t);
  f.write('.tdd/state.json', { enabled: false, current: 'red' });
  assert.match((await f.invoke()).reason, /disabled/);
  f.write('.tdd/state.json', { enabled: true, current: 'red' });
  f.write('.tdd/rules.json', { testCommands: ['dotnet test unrelated.csproj'] });
  assert.match((await f.invoke()).reason, /matching/);
  rmSync(join(f.root, '.tdd-red-validator.json'));
  assert.equal((await f.invoke()).kind, 'deny');
  assert.equal(f.calls.length, 0);
});
test('no cwd fallback; session registry fallback is allowed', async t => {
  const f = fixture(t);
  assert.match((await f.invoke({ agent: {} })).reason, /workspace/);
  assert.equal((await f.invoke({ agent: { id: 'one' } })).kind, 'allow');
});
test('cancellation before and during tests is not a RED', async t => {
  const controller = new AbortController();
  const f = fixture(t, { onTest: () => controller.abort() });
  assert.deepEqual(await f.invoke({ signal: controller.signal }), { kind: 'cancel' });
  assert.equal(f.advances(), 0);
  assert.ok(!existsSync(f.dirs[0]));
  const before = f.calls.length;
  assert.deepEqual(await f.invoke({ signal: controller.signal }), { kind: 'cancel' });
  assert.equal(f.calls.length, before);
});
test('phase/config changes during validation are blocked', async t => {
  const f = fixture(t, { onTest: (_spec, root) => writeFileSync(join(root, '.tdd/state.json'), '{"enabled":true,"current":"green"}') });
  assert.match((await f.invoke()).reason, /changed during validation/);
});
test('another pre-execute policy can deny without being overridden', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.invoke({}, async () => ({ kind: 'deny', reason: 'policy' })), { kind: 'deny', reason: 'policy' });
});

test('guard blocks a transition even if a different pre hook short-circuits the waterfall', t => {
  const f = fixture(t);
  assert.match(f.guard({ name: 'next_tdd_phase' }), /no verified test result/);
  assert.equal(f.guard({ name: 'read' }), undefined);
});
test('source edits during testing invalidate the receipt', async t => {
  const f = fixture(t, { onTest: (_spec, root) => writeFileSync(join(root, 'src/Calc.cs'), '// changed') });
  assert.match((await f.invoke()).reason, /configured source files changed/);
  assert.equal(f.advances(), 0);
});
