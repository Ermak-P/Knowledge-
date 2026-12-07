// Optional mutation qualification, disposable candidate only. No installation,
// no change to acceptance verdict or repair authority based on mutation score.
import {realpathSync,existsSync,lstatSync,readdirSync,readFileSync} from 'node:fs'
import {join,isAbsolute,basename} from 'node:path'
import {runQualificationProcess} from '../../scripts/qualification-process.mjs'
import {optionalMutationDecision} from '../../src/core/testing/systematic-tdd-policy.ts'
export function qualifyStryker({candidate,green,scope,toolPath,diagnostic}){
  const enabled=toolPath!==undefined
  const decision=optionalMutationDecision({enabled,green:{status:green?.classifier==='test_pass'&&green.outcome==='pass'?'pass':'fail',fingerprint:green?.fingerprint?.tree},available:typeof toolPath==='string'&&isAbsolute(toolPath)&&existsSync(toolPath),budgetMs:180000,scope})
  if(decision.status!=='eligible')return decision
  if(scope.length!==1||scope[0]!=='App/Subject.cs')return {status:'skipped',reason:'mutation canary scope is the disposable Subject.cs fixture only'}
  const exe=realpathSync.native(toolPath)
  if(!/^dotnet-stryker(?:\.exe)?$/i.test(basename(exe))||!lstatSync(exe).isFile())return {status:'skipped',reason:'explicit installed dotnet-stryker executable required'}
  const cwd=join(candidate,'ArithmeticTests'),out=join(cwd,'StrykerOutput')
  if(existsSync(out))return {status:'skipped',reason:'mutation output directory not fresh'}
  const start=performance.now()
  const result=runQualificationProcess(exe,[
    '--project','App.csproj','--reporter','json','--concurrency','1','--break-at','0',
    '--skip-version-check','--break-on-initial-test-failure','--mutate','**/Subject.cs'
  ],{cwd,timeout:decision.budgetMs,encoding:'utf8',maxBuffer:4*1024*1024,windowsHide:true})
  if(result.cleanupUnverified)throw Object.assign(Error('Stryker mutation process cleanup unconfirmed'),{cleanupUnverified:true})
  const version=String(result.stdout??'').replace(/\x1b\[[0-9;]*m/g,'').match(/^\s*Version:\s*v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/im)?.[1]??null
  diagnostic?.(String(result.stdout??'').slice(-3000)+'\n'+String(result.stderr??'').slice(-3000))
  if(result.error||result.status!==0||!existsSync(out))return {status:'unverified',reason:'installed Stryker did not complete; no acceptance impact',version}
  const reports=[]
  function visit(dir,depth=0){
    if(depth>6)throw Error('mutation report directory depth exceeded')
    for(const name of readdirSync(dir)){
      const p=join(dir,name),st=lstatSync(p)
      if(st.isSymbolicLink())continue
      if(st.isDirectory())visit(p,depth+1)
      else if(name==='mutation-report.json'&&st.isFile()&&st.size<=16*1024*1024)reports.push(p)
    }
  }
  visit(out)
  if(reports.length!==1)return {status:'unverified',reason:'expected one fresh JSON mutation report'}
  const doc=JSON.parse(readFileSync(reports[0],'utf8'))
  const files=Object.entries(doc.files??{}),mutants=files.flatMap(([file,data])=>(data.mutants??[]).map(m=>({file,status:m.status})))
  const inScope=m=>/(?:^|[\\/])Subject\.cs$/.test(m.file)
  const scoped=mutants.filter(inScope)
  if(!scoped.some(m=>m.status==='Killed')||mutants.some(m=>typeof m.status!=='string'||(!inScope(m)&&m.status!=='Ignored')))return {status:'unverified',reason:'no killed scoped mutant or active mutation outside expected scope'}
  const counts={}
  for(const m of scoped)counts[m.status]=(counts[m.status]??0)+1
  return {status:'observed',version,elapsedMs:Math.round(performance.now()-start),counts,ignoredOutsideScope:mutants.length-scoped.length,advisoryOnly:true}
}
