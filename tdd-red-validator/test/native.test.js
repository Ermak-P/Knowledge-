import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit';
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local';
import * as enforcer from 'tdd-enforcer';
import * as validator from '../index.js';

const command = 'dotnet test "tests/Calc.Tests.csproj" --configuration Debug --framework net10.0 --disable-build-servers';

// Real upstream plugin and DSH registry/subprocess. Only the dotnet executable
// is simulated: this test is portable and does not restore NuGet packages.
const fakeDotnet = `
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const mode = readFileSync('mode.txt', 'utf8');
appendFileSync('calls.log', args[0] + (args.includes('--no-build') ? ':verified' : '') + '\\n');
if (mode === 'hang') await new Promise(resolve => setTimeout(resolve, 60000));
if (mode === 'compile') { console.error('error CS0103: missing symbol'); process.exit(1); }
if (args[0] === 'build') process.exit(0);
if (args.includes('--results-directory')) {
  const fail = mode === 'red';
  const esc = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
  const dll = esc(join(process.cwd(), 'tests/Calc.Tests.dll'));
  const stack = esc('at FluentAssertions.Execution.AssertionScope.FailWith()\\nat Calc.Tests.Add() in ' + join(process.cwd(), 'tests/CalcTests.cs') + ':line 3');
  const xml = '<TestRun><TestDefinitions><UnitTest id="a" storage="' + dll + '"><TestMethod className="Calc.Tests" name="Add" codeBase="' + dll + '" adapterTypeName="executor://xunit/VsTestRunner3/netcore/"/></UnitTest></TestDefinitions><Results><UnitTestResult testId="a" testName="Calc.Tests.Add" outcome="' + (fail ? 'Failed' : 'Passed') + '"><Output><ErrorInfo><Message>Expected 4, found 3.</Message><StackTrace>' + stack + '</StackTrace></ErrorInfo></Output></UnitTestResult></Results><ResultSummary outcome="' + (fail ? 'Failed' : 'Completed') + '"><Counters total="1" executed="1" passed="' + (fail ? 0 : 1) + '" failed="' + (fail ? 1 : 0) + '"/></ResultSummary></TestRun>';
  writeFileSync(join(args[args.indexOf('--results-directory') + 1], 'validator.trx'), xml);
}
process.exit(mode === 'red' ? 1 : 0);
`;

async function runtime(t, { protectedGate = true, shortCircuit = false, mode = 'compile' } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'red-validator-native-'));
  const root = join(temp, 'project'), bin = join(temp, 'bin');
  mkdirSync(bin);
  for (const dir of ['.tdd', 'src', 'tests']) mkdirSync(join(root, dir), { recursive: true });
  const put = (p, value) => writeFileSync(join(root, p), typeof value === 'string' ? value : JSON.stringify(value));
  put('.tdd/state.json', { enabled: true, current: 'red' });
  put('.tdd/rules.json', {
    blockedInRed: ['src/**'], blockedInGreen: ['tests/**'],
    testCommands: [command], timeoutSeconds: mode === 'hang' ? 1 : 30
  });
  put('.tdd-red-validator.json', {
    testProject: 'tests/Calc.Tests.csproj', framework: 'net10.0',
    expectedTests: ['Calc.Tests.Add'], testFiles: ['tests/CalcTests.cs'], productionFiles: ['src/Calc.cs']
  });
  put('tests/Calc.Tests.csproj', '<Project/>');
  put('tests/CalcTests.cs', '// fixture');
  put('src/Calc.cs', '// fixture');
  put('mode.txt', mode);
  const fake = join(bin, 'fake-dotnet.mjs');
  writeFileSync(fake, fakeDotnet);
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'dotnet.cmd'), '@echo off\r\n"' + process.execPath + '" "' + fake + '" %*\r\n');
  } else {
    const launcher = join(bin, 'dotnet');
    writeFileSync(launcher, '#!/bin/sh\nexec "' + process.execPath + '" "' + fake + '" "$@"\n');
    chmodSync(launcher, 0o755);
  }
  const oldPath = process.env.PATH;
  process.env.PATH = bin + delimiter + oldPath;

  const ctx = new Context(), processCtx = new Context();
  t.after(async () => {
    try { await ctx.fiber.dispose(); await processCtx.fiber.dispose(); }
    finally { process.env.PATH = oldPath; rmSync(temp, { recursive: true, force: true }); }
  });
  await processCtx.plugin(LocalSubprocessRuntime);
  ctx.provide('systemPrompt', { tools: () => () => {} });
  ctx.provide('sessions', { get: () => undefined });
  // Call real DSH native process provider with a known executable instead
  // of relying on Windows .cmd support in its argv-only spawn primitive.
  ctx.provide('subprocess', {
    spawn: spec => processCtx.subprocess.spawn({ ...spec, argv: [process.execPath, fake, ...spec.argv.slice(1)] })
  });
  await ctx.plugin(ToolsService);
  ctx.tools.setRoot(new NativeToolRegistry());
  if (shortCircuit) ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }));
  await ctx.plugin(enforcer);
  if (protectedGate) await ctx.plugin(validator);
  let count = 0;
  const agent = { id: 'fixture', session: { header: { cwd: root } } };
  const advance = () => executeModelToolFixture(ctx, {
    callId: 'native-' + ++count, name: 'next_tdd_phase', arguments: {},
    agent, signal: new AbortController().signal
  });
  const phase = () => JSON.parse(readFileSync(join(root, '.tdd/state.json'), 'utf8')).current;
  const calls = () => readFileSync(join(root, 'calls.log'), 'utf8').trim().split('\n');
  return { advance, phase, put, calls };
}

test('published tdd-enforcer 0.7.0 + DSH 0.3.0-rc.1 native transition pipeline', async t => {
  await t.test('negative control: upstream alone admits a compiler failure', async t => {
    const f = await runtime(t, { protectedGate: false });
    const result = await f.advance();
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(f.phase(), 'green');
    assert.deepEqual(f.calls(), ['test']);
  });
  await t.test('validator stops the same compiler failure before upstream and leaves RED intact', async t => {
    const f = await runtime(t);
    const result = await f.advance();
    assert.equal(result.isError, true);
    assert.match(result.error.message, /Build\/restore failed/);
    assert.equal(f.phase(), 'red');
    assert.deepEqual(f.calls(), ['build']);
  });
  await t.test('actual native RED → GREEN → RED with upstream phase snapshots', async t => {
    const f = await runtime(t, { mode: 'red' });
    const red = await f.advance();
    assert.equal(red.isError, false, JSON.stringify(red));
    assert.equal(f.phase(), 'green');
    f.put('mode.txt', 'green');
    const green = await f.advance();
    assert.equal(green.isError, false, JSON.stringify(green));
    assert.equal(f.phase(), 'red');
    assert.deepEqual(f.calls(), ['build', 'test:verified', 'test', 'build', 'test:verified', 'test']);
  });
  await t.test('native subprocess timeout blocks RED and settles its process', async t => {
    const f = await runtime(t, { mode: 'hang' });
    const result = await f.advance();
    assert.equal(result.isError, true);
    assert.match(result.error.message, /timed out/);
    assert.equal(f.phase(), 'red');
    assert.deepEqual(f.calls(), ['build']);
  });
  await t.test('monotonic guard denies an earlier middleware bypassing pre-execute', async t => {
    const f = await runtime(t, { shortCircuit: true });
    const result = await f.advance();
    assert.equal(result.isError, true);
    assert.match(result.error.message, /no verified test result/);
    assert.equal(f.phase(), 'red');
  });
});
