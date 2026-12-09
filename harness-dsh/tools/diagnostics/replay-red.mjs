// Offline diagnostic reproduction, not a replacement for live execution.
import { readFileSync, lstatSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { createHash } from 'node:crypto'
import * as xml from 'fast-xml-parser'
import { createTrxParser,summarizeTrx,bindTrxToProject } from '../../src/dotnet/index.ts'
import { redMismatch } from '../../src/core/testing/tdd.ts'
import { redExpectationError } from '../../src/reprolab/red-verifier.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
try{
  const path=process.argv[2]
  if(!path||!/^red-contract-\d{4}\.json$/.test(basename(path)))throw Error('Usage: npm run replay:red -- <red-contract-NNNN.json>')
  const contract=JSON.parse(readFileSync(path,'utf8'))
  if(contract.version!==1||!Number.isInteger(contract.firstCheck)||contract.lastCheck!==contract.firstCheck+1||contract.lastCheck<1||contract.lastCheck>128)throw Error('Contract does not point to one actual retained check')
  const invalid=redExpectationError(contract.expected,contract.baselineFailures??[],contract.baselineRows??[])
  if(invalid)throw Error('Invalid retained RED contract: '+invalid)
  const dir=join(dirname(path),String(contract.lastCheck).padStart(4,'0'))
  const manifest=JSON.parse(readFileSync(join(dir,'manifest.json'),'utf8'))
  if(manifest.version!==1||manifest.phase!=='test_failure'||manifest.reused||manifest.timedOut||manifest.aborted||manifest.exitCode===0||manifest.exitCode==null)throw Error('Retained check is not a settled genuine RED execution')
  if(manifest.omitted?.some(n=>/\.trx$|TRX files/.test(n)))throw Error('TRX evidence is incomplete')
  const parser=createTrxParser(xml)
  const entries=manifest.entries.filter(e=>/^result-\d{3}\.trx$/.test(e.name))
  if(!entries.length||entries.length>100||new Set(entries.map(e=>e.name)).size!==entries.length)throw Error('Missing or ambiguous retained TRX entries')
  const documents=entries.map(e=>{
    const file=join(dir,e.name),st=lstatSync(file)
    if(!st.isFile()||st.size!==e.bytes||st.size>64*1024*1024)throw Error('TRX length or type mismatch: '+e.name)
    const data=readFileSync(file)
    if(sha(data)!==e.sha256)throw Error('TRX checksum mismatch: '+e.name)
    return parser(data.toString('utf8'))
  })
  let run=summarizeTrx(documents,{requireIdentity:true})
  if(manifest.projectProvenance){
    const entry=manifest.entries.find(e=>e.name==='test-project.json')
    if(!entry)throw Error('Retained project provenance is incomplete')
    const file=join(dir,entry.name),st=lstatSync(file)
    if(!st.isFile()||st.size!==entry.bytes||st.size>64*1024*1024)throw Error('Invalid retained project provenance file')
    const data=readFileSync(file)
    if(sha(data)!==entry.sha256)throw Error('Project provenance checksum mismatch')
    const provenance=JSON.parse(data.toString('utf8')),aliases=new Map(provenance.aliases)
    run=bindTrxToProject(run,provenance.project,path=>aliases.get(path))
  }
  if(run.failed===0||run.skipped!==0)throw Error('Not a complete failed test run')
  const mismatch=redMismatch(contract.expected,contract.baselineFailures??[],run,contract.baselineRows??[])
  const result={diagnosticOnly:true,taskId:contract.taskId,original:contract.result,replayed:{matched:mismatch===null,total:run.total,failed:run.failed,reason:mismatch?.reason??null}}
  console.log(JSON.stringify(result,null,2))
  if(mismatch)process.exitCode=1
}catch(error){console.error(String(error));process.exitCode=1}
