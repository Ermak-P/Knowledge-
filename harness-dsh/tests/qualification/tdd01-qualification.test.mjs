import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {parseArgs,validateManifest,sourceFor,projectFor,readSarif,classifyPair} from '../../tests/qualification/qualify-tdd01.mjs'

const manifest=JSON.parse(readFileSync(new URL('../../tests/qualification/tdd-01/cases.json',import.meta.url),'utf8'))
const good={valid:true,exitCode:0,diagnostics:[]}
const diag=(id,file='file:///tmp/Probe.cs',level='warning')=>({id,file,level})
test('qualification fixtures have unique ids, pinned versions and profile canaries',()=>{
  assert.equal(validateManifest(manifest),manifest)
  for(const [id,p] of Object.entries(manifest.profiles)){
    const cases=manifest.cases.filter(c=>c.profile===id)
    assert.ok(cases.some(c=>c.canary&&c.rule))
    for(const c of cases){
      assert.match(sourceFor(c,p,'bad'),/public class ProbeFixture/)
      assert.match(sourceFor(c,p,'good'),/public class ProbeFixture/)
      const project=projectFor(manifest,c,p)
      assert.match(project,/<NuGetAudit>false<\/NuGetAudit>/)
      for(const v of Object.values(p.packages))assert.ok(project.includes('Version="['+v+']"'))
    }
  }
})
test('manifest rejects duplicate case ids, missing profiles and unpinned packages',()=>{
  const bad=structuredClone(manifest);bad.cases.push(bad.cases[0]);assert.throws(()=>validateManifest(bad),/duplicate/)
  const version=structuredClone(manifest);version.profiles.mstest.packages['MSTest.Analyzers']='*';assert.throws(()=>validateManifest(version),/exact/)
  const profile=structuredClone(manifest);profile.cases[0].profile='absent';assert.throws(()=>validateManifest(profile),/invalid/)
})
test('documented analyzer detection requires bad-only rule evidence',()=>{
  const c={profile:'mstest',rule:'MSTEST0017'},p={prefix:'MSTEST'}
  const bad={...good,diagnostics:[diag(c.rule)]}
  assert.deepEqual(classifyPair(c,p,bad,good),{status:'rule-detected',rule:c.rule})
  assert.equal(classifyPair(c,p,bad,bad).status,'gap')
  assert.equal(classifyPair(c,p,good,good).status,'gap')
  assert.equal(classifyPair(c,p,{...bad,valid:false},good).status,'unverified')
  assert.equal(classifyPair(c,p,bad,{...good,exitCode:1}).status,'unverified')
  assert.equal(classifyPair(c,p,{...bad,exitCode:1},good).status,'unverified')
})
test('unmapped findings are candidates, not confirmed coverage; exact membership is a control',()=>{
  const c={profile:'fluent',rule:null},p={prefix:'FAA'}
  const bad={...good,diagnostics:[diag('FAA0001'),diag('CS1234'),diag('FAA9999','other.cs')]}
  assert.deepEqual(classifyPair(c,p,bad,good),{status:'candidate-review',candidates:['FAA0001']})
  assert.equal(classifyPair(c,p,good,good).status,'gap')
  assert.equal(classifyPair({...c,control:true},p,bad,bad).status,'control-observed')
})
test('compiler rejection is distinct from analyzer warning and accepts project-level diagnostic',()=>{
  const c={profile:'compiler',rule:'CS5001'},p={prefix:'CS'}
  const bad={...good,exitCode:1,diagnostics:[diag('CS5001','','error')]}
  assert.equal(classifyPair(c,p,bad,good).status,'rule-detected')
  assert.equal(classifyPair(c,p,{...bad,exitCode:0},good).status,'unverified')
})
test('SARIF retains location and rule, rejects missing execution report',()=>{
  const d=readSarif({runs:[{results:[{ruleId:'FAA0001',level:'warning',message:{text:'message'},locations:[{physicalLocation:{artifactLocation:{uri:'Probe.cs'},region:{startLine:7}}}]}]}]})
  assert.deepEqual(d,[{id:'FAA0001',level:'warning',message:'message',file:'Probe.cs',line:7}])
  assert.throws(()=>readSarif({runs:[]}),/missing/)
  assert.throws(()=>readSarif({runs:[{}]}),/missing/)
})
test('command flags are explicit, timeouts bounded, unknown flags fail',()=>{
  const opts=parseArgs(['--feed','C:\\offline-feed','--feed','C:\\other','--timeout-ms','3000'])
  assert.equal(opts.feeds.length,2);assert.equal(opts.timeout,3000)
  assert.throws(()=>parseArgs(['--timeout-ms','0']),/timeout/)
  assert.throws(()=>parseArgs(['--out']),/missing/)
  assert.throws(()=>parseArgs(['--unknown','value']),/unknown/)
})
