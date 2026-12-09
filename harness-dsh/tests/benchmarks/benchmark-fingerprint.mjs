import { performance } from 'node:perf_hooks'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as stalegreen from 'stalegreen'
import assert from 'node:assert/strict'
const implementation=resolve(process.argv[6]??fileURLToPath(new URL('../..',import.meta.url)))
const {createWorkspaceFingerprint,projectRoot,gitFiles}=await import(pathToFileURL(join(implementation,'src','dotnet','index.ts')).href)
// Git status can refresh the index by default. Disable optional writes and
// external filesystem monitor hooks before invoking any repository command.
process.env.GIT_OPTIONAL_LOCKS='0'
const configCount=Number(process.env.GIT_CONFIG_COUNT??0)
assert(Number.isSafeInteger(configCount)&&configCount>=0)
process.env.GIT_CONFIG_COUNT=String(configCount+1)
process.env['GIT_CONFIG_KEY_'+configCount]='core.fsmonitor'
process.env['GIT_CONFIG_VALUE_'+configCount]='false'
delete process.env.GIT_TRACE2_EVENT
const root=projectRoot(process.argv[2]??process.cwd())
const iterations=Number(process.argv[3]??30),budget=Number(process.argv[4]??60000)
assert(Number.isInteger(iterations)&&iterations>=1&&iterations<=1000)
assert(Number.isInteger(budget)&&budget>=150&&budget<=60000)
const strategy=process.argv[5]??'auto'
assert(['auto','legacy','native','combined','parallel','directory'].includes(strategy))
const paths=gitFiles(root).length
const traceParent=realpathSync.native(tmpdir())
const traceRelative=relative(root,traceParent)
assert(traceRelative&&(isAbsolute(traceRelative)||traceRelative==='..'||traceRelative.startsWith('..'+sep)),'TEMP must be outside the benchmarked repository')
const traceDir=mkdtempSync(join(traceParent,'dsh-fingerprint-trace-'))
const tracePath=join(traceDir,'git-trace.jsonl')
const samples=[]
let metrics
const fingerprint=createWorkspaceFingerprint(root,stalegreen,budget,value=>{metrics=value},{strategy})
try{
  process.env.GIT_TRACE2_EVENT=tracePath
  for(let i=0;i<iterations+1;i++){
    writeFileSync(tracePath,'')
    const start=performance.now(),cpu=process.cpuUsage()
    const result=fingerprint()
    const elapsedMs=performance.now()-start,cpuUsed=process.cpuUsage(cpu)
    const gitCalls=readFileSync(tracePath,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line))
      .filter(event=>event.event==='start').length
    assert(gitCalls||!result.available,'Git trace missing for an available fingerprint')
    samples.push({index:i,elapsedMs,cpu:cpuUsed,rssBytes:process.memoryUsage().rss,available:result.available,reason:result.reason,gitCalls,metrics})
  }
}finally{
  delete process.env.GIT_TRACE2_EVENT
  rmSync(traceDir,{recursive:true,force:true})
}
const warm=samples.slice(1).map(x=>x.elapsedMs).sort((a,b)=>a-b)
const q=p=>warm[Math.max(0,Math.ceil(p*warm.length)-1)]
const median=warm.length%2?q(.5):(q(.5)+warm[warm.length/2])/2
const git=execFileSync('git',['--version'],{encoding:'utf8',windowsHide:true}).trim()
console.log(JSON.stringify({root,node:process.version,git,platform:process.platform,strategy,implementation,paths,budgetMs:budget,fingerprintComputations:samples.length,gitCalls:samples.reduce((n,s)=>n+s.gitCalls,0),firstMs:samples[0].elapsedMs,minMs:q(0),medianMs:median,p95Ms:q(.95),maxMs:q(1),unavailable:samples.filter(x=>!x.available).length,samples},null,2))
if(samples.some(x=>!x.available))process.exitCode=1
