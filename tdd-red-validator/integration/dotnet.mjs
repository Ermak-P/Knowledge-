// Explicit opt-in: real SDK, NuGet restore, DSH and upstream enforcer.
// Run with .NET 10 SDK on PATH: npm run test:dotnet
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit';
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local';
import * as enforcer from 'tdd-enforcer';
import * as validator from '../index.js';

test('real .NET: compile error stays RED, FluentAssertions RED and passing GREEN complete', { timeout: 600000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'red-validator-dotnet-'));
  const ctx = new Context();
  t.after(async () => { try { await ctx.fiber.dispose(); } finally { rmSync(root, { recursive: true, force: true }); } });
  for (const dir of ['.tdd', 'src', 'tests']) mkdirSync(join(root, dir));
  const put = (path, value) => writeFileSync(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
  put('.gitignore', 'bin/\nobj/\nTestResults/\n');
  put('.tdd/state.json', { enabled: true, current: 'red' });
  put('.tdd/rules.json', {
    blockedInRed: ['src/**'], blockedInGreen: ['tests/**'],
    testCommands: ['dotnet test "tests/Calc.Tests.csproj" --configuration Debug --framework net10.0 --disable-build-servers'],
    timeoutSeconds: 240
  });
  const contract = {
    testProject: 'tests/Calc.Tests.csproj', framework: 'net10.0', expectedTests: ['Sample.CalcTests.Add'],
    testFiles: ['tests/CalcTests.cs'], productionFiles: ['src/Calc.cs']
  };
  put('.tdd-red-validator.json', contract);
  put('src/Calc.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>');
  put('tests/Calc.Tests.csproj', `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.1" />
    <PackageReference Include="xunit" Version="2.9.3" />
    <PackageReference Include="xunit.runner.visualstudio" Version="3.1.4" />
    <PackageReference Include="FluentAssertions" Version="7.2.0" />
    <ProjectReference Include="../src/Calc.csproj" />
  </ItemGroup></Project>`);
  put('tests/CalcTests.cs', 'using Xunit; using FluentAssertions; namespace Sample; public class CalcTests { [Fact] public void Add() { Calc.Add(2, 2).Should().Be(4); } }');
  put('src/Calc.cs', 'namespace Sample; public static class Calc { public static int Add(int a, int b) => missing; public static int Subtract(int a, int b) => throw new System.NotImplementedException(); }');
  ctx.provide('systemPrompt', { tools: () => () => {} });
  ctx.provide('sessions', { get: () => undefined });
  await ctx.plugin(ToolsService);
  await ctx.plugin(LocalSubprocessRuntime);
  ctx.tools.setRoot(new NativeToolRegistry());
  await ctx.plugin(enforcer);
  await ctx.plugin(validator);
  let count = 0;
  const agent = { id: 'dotnet-fixture', session: { header: { cwd: root } } };
  const advance = () => executeModelToolFixture(ctx, {
    callId: 'native-' + ++count, name: 'next_tdd_phase', arguments: {}, agent, signal: new AbortController().signal
  });
  const phase = () => JSON.parse(readFileSync(join(root, '.tdd/state.json'), 'utf8')).current;
  const compile = await advance();
  assert.equal(compile.isError, true);
  assert.match(compile.error.message, /CS0103/, compile.error.message);
  assert.equal(phase(), 'red');

  put('src/Calc.cs', 'namespace Sample; public static class Calc { public static int Add(int a, int b) => a + b - 1; public static int Subtract(int a, int b) => throw new System.NotImplementedException(); }');
  const red = await advance();
  assert.equal(red.isError, false, JSON.stringify(red));
  assert.equal(phase(), 'green');
  put('src/Calc.cs', 'namespace Sample; public static class Calc { public static int Add(int a, int b) => a + b; public static int Subtract(int a, int b) => throw new System.NotImplementedException(); }');
  const green = await advance();
  assert.equal(green.isError, false, JSON.stringify(green));
  assert.equal(phase(), 'red');

  // A genuinely new RED against an already existing production stub.
  put('tests/CalcTests.cs', 'using Xunit; using FluentAssertions; namespace Sample; public class CalcTests { [Fact] public void Add() { Calc.Add(2, 2).Should().Be(4); } [Fact] public void Subtract() { Calc.Subtract(5, 2).Should().Be(3); } }');
  put('.tdd-red-validator.json', { ...contract, expectedTests: ['Sample.CalcTests.Subtract'] });
  const stub = await advance();
  assert.equal(stub.isError, false, JSON.stringify(stub));
  assert.equal(phase(), 'green');
  put('src/Calc.cs', 'namespace Sample; public static class Calc { public static int Add(int a, int b) => a + b; public static int Subtract(int a, int b) => a - b; }');
  const fixed = await advance();
  assert.equal(fixed.isError, false, JSON.stringify(fixed));
  assert.equal(phase(), 'red');
});
