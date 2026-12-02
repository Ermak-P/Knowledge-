// Production shadow repair: a bounded, immutable source proposal is NOT a
// DefectProof, a verified RED/GREEN receipt, or permission to publish.
import {createHash} from 'node:crypto'
import {readFileSync,lstatSync,realpathSync} from 'node:fs'
import {resolve} from 'node:path'
import {safePath,isControlFile,isTestPath} from './dotnet.ts'
import {canonical} from './systematic-tdd-policy.ts'
import {validateGreenDiagnosis} from './test-review-policy.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const text=v=>typeof v==='string'&&v.trim().length>0
export const frozenProposalMode='frozen-test-proposal'
export const frozenProposalSchema={type:'object',properties:{verdict:{type:'string',enum:['pass','blocked']},detail:{type:'string'},replacement:{type:'string'}},required:['verdict','detail','replacement'],additionalProperties:false}
export function proposalToolAllowed(name){return name==='structured_output'}
const maxSourceBytes=48*1024,maxCandidateBytes=48*1024
function decode(bytes){
  // The host cannot faithfully preserve non-UTF8 text with this interface.
  if(bytes.includes(0))throw Error('proposal source is not UTF-8 text')
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
}
function readSource(root,path,limit){
  const file=resolve(root,safePath(root,path,'hash')),st=lstatSync(file)
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||realpathSync.native(file)!==file||st.size>limit)throw Error('unsupported proposal source: '+path)
  const bytes=readFileSync(file)
  if(bytes.length!==st.size)throw Error('proposal source changed: '+path)
  decode(bytes)
  return bytes
}
export async function prepareFrozenTestProposal({store,workspace,runId,state,green,evidence,review,request,testProjects,fresh,compare,checkTdd,assertOwned,signal,propose}){
  const task=state.task,red=state.red,cp=red?.checkpoint,d=review?.structured
  const invalid=validateGreenDiagnosis(task,evidence,review)
  if(invalid||d.classification!=='test-defect'||!review.producer?.agentId||!review.producer?.sessionId)throw Error(invalid??'independent test-defect diagnosis required')
  if(!red?.valid||!hex(cp?.checkpointHash)||!hex(red.commandHash)||!hex(evidence.signature)||!red.workspaceFingerprint?.available||!text(red.workspaceFingerprint.tree))throw Error('proposal requires persisted trusted RED and exact failed GREEN evidence')
  const candidates=d.paths.filter(p=>task.testFiles.includes(p)&&/\.cs$/i.test(p)&&!isControlFile(p)&&isTestPath(p,testProjects)&&!task.codingFiles.some(c=>c.toLowerCase()===p.toLowerCase()))
  if(candidates.length!==1)throw Error('proposal requires exactly one independently cited assigned test source')
  const path=candidates[0],paths=[...new Set([...d.paths,...task.testFiles.filter(p=>/\.cs$/i.test(p))])].sort()
  if(paths.length>24||paths.some(p=>!/\.cs$/i.test(p)))throw Error('proposal source scope exceeds supported C# inventory')
  const live=green.run?.fingerprint
  const guard=()=>{signal?.throwIfAborted();assertOwned();if(!live?.available||!live.tree||compare(live,review.fingerprint)!=='same'||compare(live,fresh())!=='same'||!checkTdd(state,red))throw Error('frozen proposal evidence stale')}
  guard()
  const before=store.readReviewSources({checkpointHash:cp.checkpointHash,runId,taskId:task.id,commandHash:red.commandHash,sourceFingerprint:red.workspaceFingerprint.tree,paths,maxBytes:maxSourceBytes})
  let budget=maxSourceBytes
  const sources=paths.map(p=>{
    const original=before.get(p),current=readSource(workspace,p,budget)
    if(!original)throw Error('missing original source: '+p)
    if(task.testFiles.includes(p)&&!current.equals(original))throw Error('frozen test differs from persisted RED: '+p)
    budget-=original.length+current.length
    if(budget<0)throw Error('proposal source budget exceeded')
    return {path:p,red:decode(original),...(current.equals(original)?{}:{green:decode(current)})}
  })
  const original=before.get(path),expectedHash=sha(original)
  guard()
  const result=await propose({request,task,mode:frozenProposalMode,target:path,diagnosis:d,actualGreenFailures:evidence,actualRedFailures:red.failureEvidence,sourceSnapshots:sources},frozenProposalSchema)
  guard()
  if(!result?.producer?.agentId||!result.producer.sessionId||result.producer.agentId===review.producer.agentId||result.producer.sessionId===review.producer.sessionId||compare(live,result.fingerprint)!=='same')throw Error('proposal producer or freshness unverified')
  const value=result.structured
  if(!value||!['pass','blocked'].includes(value.verdict)||!text(value.detail)||value.detail.length>4000||typeof value.replacement!=='string')throw Error('invalid frozen test proposal result')
  if(value.verdict==='blocked')throw Error('Testing could not propose a repair: '+value.detail)
  if(!text(value.replacement)||value.replacement.includes('\0')||Buffer.byteLength(value.replacement)>maxCandidateBytes)throw Error('invalid or oversized test replacement')
  // Retain the source's BOM and newline convention. No decoding repair or
  // arbitrary paths supplied by the model are accepted.
  let replacement=value.replacement.replace(/^\uFEFF/,'').replace(/\r\n|\r/g,'\n')
  if(decode(original).includes('\r\n'))replacement=replacement.replaceAll('\n','\r\n')
  if(decode(original).startsWith('\uFEFF'))replacement='\uFEFF'+replacement
  const candidate=Buffer.from(replacement,'utf8'),candidateHash=sha(candidate)
  if(candidateHash===expectedHash||candidate.length>maxCandidateBytes)throw Error('proposal made no source change or exceeds limit')
  guard()
  const manifest={schemaVersion:1,status:'unverified-proposal',runId,taskId:task.id,checkpointHash:cp.checkpointHash,commandHash:red.commandHash,workspaceFingerprint:live.tree,defectSignature:evidence.signature,path,expectedHash,candidateHash,verifierIdentity:review.producer.agentId,testingIdentity:result.producer.agentId,diagnosisHash:sha(canonical(d)),evidenceHash:sha(canonical(evidence)),detail:value.detail}
  const saved=store.saveReviewProposal({manifest,candidate})
  guard()
  return {...saved,status:'unverified-proposal',candidateHash,path,reason:'candidate saved only; isolated replay and independent acceptance not established'}
}
