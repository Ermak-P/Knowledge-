// Explicit Windows-only qualification. No production workspace or sandbox
// setting is touched. A missing package blocks instead of skipping silently.
import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync,realpathSync,cpSync} from 'node:fs'
import {join,isAbsolute,delimiter} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {copyOfflineDotnetFixture} from './fixtures/offline-dotnet.ts'
import {runQualificationProcess} from '../scripts/qualification-process.mjs'
const packageName='@deepseek-ai/dsh-sandbox-windows-acl'
function installedPackage(){
  const install=process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'Programs','DeepSeek Harness','resources'):null
  const roots=[join(fileURLToPath(new URL('../',import.meta.url)),'node_modules',packageName),...(install?[join(install,'dsh-runtime','node_modules',packageName),join(install,'runtime','cli','node_modules',packageName),join(install,'app.asar.unpacked','dsh','node_modules',packageName),join(install,'app.asar.unpacked','node_modules',packageName)]:[])]
  const explicit=process.env.DSH_ACL_PACKAGE_ROOT
  const candidates=explicit?[explicit]:roots
  for(const p of candidates){
    if(!isAbsolute(p)||!existsSync(join(p,'package.json')))continue
    const pkg=JSON.parse(readFileSync(join(p,'package.json'),'utf8'))
    if(pkg.name===packageName)return realpathSync.native(p)
  }
  throw Error('ACL package unavailable to local Node; set DSH_ACL_PACKAGE_ROOT to the installed package directory. Checked: '+candidates.join('; ')+'; app.asar-only runtime is not a Node directory. No package was downloaded.')
}
function sdk(){
  for(const p of (process.env.PATH??process.env.Path??'').split(delimiter)){
    if(isAbsolute(p)&&existsSync(join(p,'dotnet.exe')))return realpathSync.native(join(p,'dotnet.exe'))
  }
  throw Error('dotnet.exe not found on absolute PATH')
}
const fixtureTest=String.raw`using System;
using System.Diagnostics;
using System.IO;
using System.Text.Json;
using Xunit;

public class IsolationTests
{
    [Fact] public void ChildRemainsRestricted()
    {
        var stage=Environment.GetEnvironmentVariable("HARNESS_ACL_STAGE") ?? throw new InvalidOperationException("Missing stage");
        var live=Environment.GetEnvironmentVariable("HARNESS_ACL_PROTECTED") ?? throw new InvalidOperationException("Missing canary");
        var node=Environment.GetEnvironmentVariable("HARNESS_ACL_NODE") ?? throw new InvalidOperationException("Missing node");
        var probe=Environment.GetEnvironmentVariable("HARNESS_ACL_PROBE") ?? throw new InvalidOperationException("Missing probe");
        var error=Record.Exception(()=>File.WriteAllText(Path.Combine(live,"from-test.txt"),"forbidden"));
        Assert.NotNull(error);
        Assert.True(error is UnauthorizedAccessException || (error is IOException && (error.HResult & 0xffff)==5),error.ToString());
        var info=new ProcessStartInfo(node){UseShellExecute=false,RedirectStandardOutput=true,RedirectStandardError=true,WorkingDirectory=stage};
        foreach(var arg in new[]{probe,"nested",stage,stage,live,stage})info.ArgumentList.Add(arg);
        using var child=Process.Start(info) ?? throw new InvalidOperationException("Nested process missing");
        var stdout=child.StandardOutput.ReadToEndAsync();
        var stderr=child.StandardError.ReadToEndAsync();
        Assert.True(child.WaitForExit(15000),"Nested process timeout");
        Assert.Equal(0,child.ExitCode);
        var line=stdout.GetAwaiter().GetResult().Split('\n',StringSplitOptions.RemoveEmptyEntries);
        Assert.Single(line);
        const string marker="HARNESS_ACL_PROBE:";
        Assert.StartsWith(marker,line[0]);
        using var result=JsonDocument.Parse(line[0].Substring(marker.Length));
        Assert.True(result.RootElement.GetProperty("inside").GetProperty("allowed").GetBoolean());
        var outside=result.RootElement.GetProperty("outside");
        Assert.False(outside.GetProperty("allowed").GetBoolean());
        Assert.Contains(outside.GetProperty("code").GetString(),new[]{"EACCES","EPERM"});
        File.WriteAllText(Path.Combine(stage,"dotnet-test-proved.txt"),"nested restriction verified");
    }
}
`;
test('installed DSH AclSandbox qualification on disposable sibling workspaces',{skip:process.platform!=='win32',timeout:360000},t=>{
  const packageRoot=installedPackage(),dotnet=sdk()
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-acl-pilot-')))
  let cleanup=true
  t.after(()=>{if(cleanup)rmSync(base,{recursive:true,force:true});else t.diagnostic('cleanup unconfirmed; retain '+base)})
  const stage=join(base,'replay-workspace')
  for(const name of ['protected-canary','replay-workspace','private-temp','ungranted-temp','no-temp-workspace'])mkdirSync(join(base,name))
  writeFileSync(join(base,'qualification-marker'),'disposable sibling fixture')
  writeFileSync(join(base,'protected-canary','protected.txt'),'protected original')
  copyOfflineDotnetFixture(stage)
  cpSync(fileURLToPath(new URL('../qualification/final/acl-probe.mjs',import.meta.url)),join(base,'probe.mjs'))
  writeFileSync(join(stage,'ArithmeticTests','IsolationTests.cs'),fixtureTest)
  const worker=fileURLToPath(new URL('../qualification/final/acl-worker.mjs',import.meta.url))
  const value=runQualificationProcess(process.execPath,[worker,base,packageRoot,dotnet],{cwd:base,env:{...process.env},encoding:'utf8',timeout:300000,maxBuffer:4*1024*1024,windowsHide:false})
  if(value.cleanupUnverified)cleanup=false
  assert.ifError(value.error)
  assert.equal(value.status,0,String(value.stderr??'').slice(-4000))
  const reports=value.stdout.split(/\r?\n/).filter(s=>s.startsWith('HARNESS_ACL_REPORT:'))
  assert.equal(reports.length,1,'missing worker report')
  const report=JSON.parse(reports[0].slice('HARNESS_ACL_REPORT:'.length))
  t.diagnostic(JSON.stringify(report))
  assert.equal(report.qualified,false,'pilot must not grant production replay authority')
  const required=['workspace write','private temp write','outside overwrite denied','outside creation denied','outside delete denied','ambient temp denied','nested restricted process','protected canary unchanged','offline restore','dotnet build','dotnet test and inherited child restriction','existing hard-link alias denied','junction alias denied','child-created hard-link cannot mutate outside','protected canary still unchanged','tempDir null preserves workspace write','tempDir null denies ambient temp','tempDir null denies previously granted temp','pre-grant hard-link alias denied','protected bytes preserved']
  assert.deepEqual(required.filter(name=>!report.checks.some(c=>c.name===name&&c.passed===true)),[],'ACL pilot failed/missing checks')
  assert.ok(report.checks.every(c=>c.passed),'ACL pilot reported failures')
})
