// Compare callbacks and TRX from the SAME disposable fixture run. Never use as production acceptance.
import { runQualificationProcess } from './qualification-process.mjs'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync, readdirSync, statSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as xml from 'fast-xml-parser'
import { createTrxParser, summarizeTrx, bindTrxToProject, trxNotificationText } from '../../src/dotnet/index.ts'
import { redRowKey } from '../../src/reprolab/red-verifier.ts'
const root=fileURLToPath(new URL('../../',import.meta.url))
const work=mkdtempSync(join(tmpdir(),'dsh-vstest-probe-'))
const report={status:'unverified',directory:work,cases:[],limitations:['No process-tree/sandbox parity claim','MTP is a separate runner and is not qualified here']}
const save=()=>writeFileSync(join(work,'comparison.json'),JSON.stringify(report,null,2))
const deadline=performance.now()+20*60*1000
const env={...process.env,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1'}
const call=(name,args,caseEnv=env)=>{
  const started=performance.now()
  const remaining=Math.floor(deadline-started)
  if(remaining<=0)throw Error('VSTest probe time budget exhausted')
  const result=runQualificationProcess('dotnet',args,{cwd:work,env:caseEnv,encoding:'utf8',maxBuffer:64*1024*1024,windowsHide:true,shell:false,timeout:Math.min(remaining,5*60*1000),killSignal:'SIGKILL'})
  writeFileSync(join(work,name+'.stdout.log'),result.stdout??'')
  writeFileSync(join(work,name+'.stderr.log'),result.stderr??'')
  if(result.cleanupUnverified||result.error?.code==='ETIMEDOUT'||result.error?.code==='ENOBUFS')report.cleanupUnverified=true
  if(result.status!==0||result.error)throw Error(name+' failed: '+(result.error??result.status))
  return {elapsedMs:Math.round(performance.now()-started)}
}
const norm=p=>{
  const real=realpathSync.native(p)
  return process.platform==='win32'?real.replaceAll('\\','/').replace(/^[A-Z]:/,m=>m.toLowerCase()):real
}
// Actual executor URIs are authoritative; labels are only expectations.
const adapterOf=uri=>{
  if(typeof uri!=='string')return null
  const u=uri.toLowerCase().replace(/\/+$/,'')
  if(u==='executor://mstestadapter/v2')return 'mstest'
  if(u==='executor://nunit3testexecutor')return 'nunit'
  if(u==='executor://xunit/vstestrunner3/netcore')return 'xunit'
  if(/^executor:\/\/xunit\/vstestrunner2(?:\/(?:netcoreapp|netfx))?$/.test(u))return 'xunit'
  return null
}
const key=(source,adapter,method,name)=>JSON.stringify([norm(source),adapter,method,name])
const inventory=rows=>rows.map(r=>JSON.stringify([r.key,r.outcome])).sort()
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
const digest=keys=>createHash('sha256').update(JSON.stringify([...keys].sort())).digest('hex')
const readTrx=dir=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>{
  const p=join(dir,e.name)
  if(e.isDirectory())return readTrx(p)
  if(!e.isFile()||!e.name.toLowerCase().endsWith('.trx'))return []
  if(statSync(p).size>64*1024*1024)throw Error('TRX exceeds diagnostic limit')
  return [createTrxParser(xml)(readFileSync(p,'utf8'))]
})
try{
  const path=process.argv[2]??process.env.DSH_QUALIFICATION_MATRIX_CONFIG
  if(!path)throw Error('Supply an offline fixture manifest; see tests/qualification/README.md')
  const manifest=JSON.parse(readFileSync(resolve(path),'utf8'))
  if(!isAbsolute(manifest.consolePath)||!Array.isArray(manifest.cases)||!manifest.cases.length)throw Error('Invalid manifest')
  const probe=join(work,'probe')
  cpSync(join(root,'tests','qualification','TranslationProbe'),probe,{recursive:true,filter:p=>!/(?:^|[\\/])(?:bin|obj)$/.test(p)})
  const project=join(probe,'TranslationProbe.csproj')
  call('restore',['restore',project,'--configfile',join(probe,'NuGet.Config')])
  call('build',['build',project,'--no-restore','-c','Release','--disable-build-servers'])
  const dll=join(probe,'bin','Release','net10.0','TranslationProbe.dll')
  for(const [i,c] of manifest.cases.entries()){
    if(typeof c.fixture!=='string'||!c.fixture||!['mstest','nunit','xunit'].includes(c.adapter)||typeof c.tfm!=='string'||!c.tfm||
       !['red','green','skipped'].includes(c.scenario)||!Array.isArray(c.sources)||!c.sources.length||
       !Array.isArray(c.extensions)||[...c.sources,...c.extensions].some(p=>typeof p!=='string'||!isAbsolute(p))||
       !c.expected||!['passed','failed','skipped'].every(k=>Number.isSafeInteger(c.expected[k])&&c.expected[k]>=0)||
       c.expected.passed+c.expected.failed+c.expected.skipped===0||
       (c.scenario==='red'&&(c.expected.failed===0||c.expected.skipped!==0))||
       (c.scenario==='green'&&(c.expected.failed!==0||c.expected.skipped!==0))||
       (c.scenario==='skipped'&&c.expected.skipped===0))throw Error('Invalid case '+i)
    const dir=join(work,'case-'+i);mkdirSync(dir)
    const results=join(dir,'trx'),input=join(dir,'input.json'),output=join(dir,'events.json')
    mkdirSync(results)
    writeFileSync(input,JSON.stringify({ConsolePath:manifest.consolePath,Sources:c.sources,Extensions:c.extensions,ResultsDirectory:results,Framework:c.framework??null}))
    const {elapsedMs}=call('case-'+i,['exec',dll,input,output],{...env,DSH_QUALIFICATION_CASE:c.scenario})
    const events=JSON.parse(readFileSync(output,'utf8'))
    const metadata=events.frameworks
    if(!Array.isArray(metadata)||metadata.length!==c.sources.length||metadata.some(x=>x.Tfm!==c.tfm)||
       !same(metadata.map(x=>norm(x.Source)).sort(),c.sources.map(norm).sort()))throw Error('actual assembly framework/source does not match fixture declaration')
    const actualSources=new Set(metadata.map(x=>norm(x.Source)))
    const actualAdapters=new Set(events.run.Rows.map(r=>adapterOf(r.Identity.Adapter)))
    if(actualAdapters.size!==1||!actualAdapters.has(c.adapter))throw Error('actual executor URI does not match fixture adapter: '+JSON.stringify([...actualAdapters]))
    if(events.run.Rows.some(r=>!actualSources.has(norm(r.Identity.Source)))||
       [...actualSources].some(source=>!events.run.Rows.some(r=>norm(r.Identity.Source)===source&&['Passed','Failed'].includes(r.Outcome))))throw Error('missing or foreign execution source in fixture')
    if(!events.discovery.Completed||events.discovery.Aborted||events.discovery.Overflow||events.discovery.Errors.length||
       events.discovery.Total<=0||events.discovery.Total!==events.discovery.Rows.length||events.discovery.Rows.some(r=>adapterOf(r.Adapter)!==c.adapter||!actualSources.has(norm(r.Source))))throw Error('incomplete or unexpected discovery provenance')
    const rows=events.run.Rows.map(r=>({key:key(r.Identity.Source,r.Identity.Adapter,r.Identity.Method,r.Identity.Name),outcome:r.Outcome,id:r.Identity.Id}))
    const documents=readTrx(results)
    const parsed=summarizeTrx(documents,{requireIdentity:true})
    // Strict TRX parsing above has already attributed each Error notification
    // to one actual failed xUnit case. Callback errors must match that inventory.
    const expectedNotifications=documents.flatMap(doc=>[doc.TestRun.ResultSummary.RunInfos?.RunInfo??[]].flat())
      .filter(info=>info['@_outcome']==='Error').map(info=>trxNotificationText(info.Text)).sort()
    const targets=c.sources.map(source=>({source:norm(source),framework:c.tfm}))
    const trxRows=bindTrxToProject(parsed,{targets},norm).results
    const fromTrx=trxRows.map(r=>{
      if(adapterOf(r.adapter)!==c.adapter)throw Error('unexpected TRX adapter')
      return {key:key(r.source,r.adapter,r.method,r.name),outcome:r.outcome==='NotExecuted'?'Skipped':r.outcome}
    })
    const counts={passed:rows.filter(r=>r.outcome==='Passed').length,failed:rows.filter(r=>r.outcome==='Failed').length,skipped:rows.filter(r=>r.outcome==='Skipped').length}
    const expectedMatch=['passed','failed','skipped'].every(k=>counts[k]===c.expected[k])
    const complete=events.run.Completed&&!events.run.Aborted&&!events.run.Canceled&&!events.run.Overflow&&events.run.HasCompletionError===false&&same([...events.run.Errors].sort(),expectedNotifications)
    const parity=complete&&expectedMatch&&same(inventory(rows),inventory(fromTrx))&&new Set(rows.map(r=>r.key)).size===rows.length
    const idCollisions=rows.length-new Set(rows.map(r=>r.id)).size
    report.cases.push({fixture:c.fixture,adapter:c.adapter,tfm:metadata[0].Tfm,actualFramework:metadata[0].Framework,executorUris:[...new Set(events.run.Rows.map(r=>r.Identity.Adapter))],scenario:c.scenario,elapsedMs,counts,expected:c.expected,parity,idCollisions,sourceCount:c.sources.length,sourceSet:digest(c.sources.map(norm)),eventInventory:digest(rows.map(r=>r.key)),eventIdInventory:digest(rows.map(r=>JSON.stringify([r.key,r.id]))),trxInventory:digest(trxRows.map(redRowKey)),events:output,trx:results})
    save()
    if(!parity)throw Error('Event/TRX identity or outcome mismatch: case '+i)
  }
  // This is per-run parity, NOT a proof of cross-run identity or exhaustive E1.
  const groups=new Map()
  for(const c of report.cases){
    const group=JSON.stringify([c.adapter,c.tfm,c.fixture])
    if(!groups.has(group))groups.set(group,[])
    groups.get(group).push(c)
  }
  report.redGreenPairs=[]
  for(const [group,cases] of groups){
    const red=cases.filter(c=>c.scenario==='red'),green=cases.filter(c=>c.scenario==='green')
    if(!red.length||!green.length){report.redGreenPairs.push({group,status:'unverified'});continue}
    const all=[...red,...green]
    const reference=red[0]
    const stable=all.every(c=>c.sourceSet===reference.sourceSet&&c.eventInventory===reference.eventInventory&&c.trxInventory===reference.trxInventory)
    const adapterIdsStable=all.every(c=>c.eventIdInventory===reference.eventIdInventory)
    report.redGreenPairs.push({group,status:stable?'stable':'mismatch',adapterIdsStable})
    if(!stable)throw Error('RED/GREEN identity inventory changed: '+group)
  }
  report.status='supplied-cases-parity-only'
  report.coverage=Object.fromEntries(['mstest','nunit','xunit'].map(adapter=>[adapter,{tfms:[...new Set(report.cases.filter(c=>c.adapter===adapter).map(c=>c.tfm))],scenarios:[...new Set(report.cases.filter(c=>c.adapter===adapter).map(c=>c.scenario))]}]))
}catch(error){report.reason=String(error);report.status='unverified-or-failed';process.exitCode=report.cleanupUnverified?124:1}
finally{save();console.log(JSON.stringify(report,null,2))}
