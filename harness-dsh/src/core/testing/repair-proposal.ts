// Production shadow repair: a bounded, immutable source proposal is NOT a
// DefectProof, a verified RED/GREEN receipt, or permission to publish.
import {createHash} from 'node:crypto'
import {readFileSync,lstatSync,realpathSync,mkdtempSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join,relative,isAbsolute,sep} from 'node:path'
import {safePath,isControlFile,isTestPath} from '../../dotnet/index.ts'
import {canonical} from './systematic-tdd-policy.ts'
import {validateGreenDiagnosis} from './test-review-policy.ts'
import {inspectTestSource} from './test-quality.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const text=v=>typeof v==='string'&&v.trim().length>0
import {frozenProposalMode} from '../../contracts/agent-host.ts'
export {frozenProposalMode} from '../../contracts/agent-host.ts'
const stringList={type:'array',items:{type:'string'}}
const proposalProperties={
  verdict:{type:'string',enum:['pass','blocked']},detail:{type:'string'},path:{type:'string'},
  criterionIds:stringList,testIdentities:stringList,expectedRed:{type:'string'},expectedGreen:{type:'string'},
  replacement:{type:'string'}
}
export const frozenProposalSchema={type:'object',properties:proposalProperties,required:Object.keys(proposalProperties),additionalProperties:false}
export const compactFrozenProposalSchema={type:'object',properties:{verdict:proposalProperties.verdict,detail:proposalProperties.detail,replacement:proposalProperties.replacement},required:['verdict','detail','replacement'],additionalProperties:false}
export function proposalToolAllowed(name){return name==='structured_output'}
const maxSourceBytes=48*1024,maxCandidateBytes=48*1024
const sameList=(actual,expected)=>Array.isArray(actual)&&actual.length===expected.length&&new Set(actual).size===actual.length&&actual.every(v=>expected.includes(v))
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
// An unverified candidate can be saved even without an executable RED
// checkpoint. It is never a publication receipt or a replayable checkpoint.
function saveObservedProposal(workspace,manifest,candidate,assertOwned){
  assertOwned()
  const root=realpathSync.native(workspace),parent=realpathSync.native(tmpdir()),rel=relative(root,parent)
  if(rel===''||!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep))throw Error('proposal temp directory overlaps workspace')
  const data=canonical(manifest)
  if(Buffer.byteLength(data)>32*1024||!Buffer.isBuffer(candidate)||!candidate.length||candidate.length>maxCandidateBytes||sha(candidate)!==manifest.candidateHash)throw Error('invalid observed candidate artifact')
  const directory=mkdtempSync(join(parent,'harness-dsh-proposal-'))
  if(realpathSync.native(directory)!==directory)throw Error('proposal directory is not canonical')
  writeFileSync(join(directory,'candidate.cs'),candidate,{flag:'wx',mode:0o600})
  writeFileSync(join(directory,'manifest.json'),data,{flag:'wx',mode:0o600})
  assertOwned()
  return {proposalId:sha(canonical([manifest.runId,manifest.taskId,manifest.defectSignature,manifest.candidateHash])),directory}
}
export async function prepareFrozenTestProposal({store,workspace,runId,state,green,evidence,review,testProjects,fresh,compare,checkTdd,assertOwned,signal,propose,compact=false,allowObserved=false}){
  const task=state.task,red=state.red,cp=red?.checkpoint,d=review?.structured
  const invalid=validateGreenDiagnosis(task,evidence,review)
  if(invalid||d.classification!=='test-defect'||!review.producer?.agentId||!review.producer?.sessionId)throw Error(invalid??'independent test-defect diagnosis required')
  const persisted=!!store&&hex(cp?.checkpointHash)
  if(!red?.valid||!persisted&&!allowObserved||!hex(red.commandHash)||!hex(evidence.signature)||!red.workspaceFingerprint?.available||!text(red.workspaceFingerprint.tree))throw Error('proposal requires trusted RED and exact failed GREEN evidence')
  if(!persisted&&!hex(red.testPatchHash))throw Error('observed proposal requires the frozen test hash')
  const nominated=Array.isArray(d.repairPaths)?d.repairPaths:d.paths
  const candidates=nominated.filter(p=>d.paths.includes(p)&&task.testFiles.includes(p)&&/\.cs$/i.test(p)&&!isControlFile(p)&&isTestPath(p,testProjects)&&!task.codingFiles.some(c=>c.toLowerCase()===p.toLowerCase()))
  if(candidates.length!==1||Array.isArray(d.repairPaths)&&candidates.length!==nominated.length)throw Error('proposal requires exactly one independently cited assigned test source')
  const path=candidates[0]
  const live=green.run?.fingerprint
  const guard=()=>{signal?.throwIfAborted();assertOwned();if(!live?.available||!live.tree||compare(live,review.fingerprint)!=='same'||compare(live,fresh())!=='same'||!checkTdd(state,red))throw Error('frozen proposal evidence stale')}
  guard()
  const original=persisted?store.readReviewSources({checkpointHash:cp.checkpointHash,runId,taskId:task.id,commandHash:red.commandHash,sourceFingerprint:red.workspaceFingerprint.tree,paths:[path],maxBytes:maxSourceBytes}).get(path):readSource(workspace,path,maxSourceBytes)
  const expectedHash=sha(original)
  if(!readSource(workspace,path,maxSourceBytes).equals(original))throw Error('frozen test differs from persisted RED: '+path)
  guard()
  const scope={path,criterionIds:[...d.criterionIds],testIdentities:[...d.testIdentities]}
  const result=await propose({
    mode:frozenProposalMode,scope:structuredClone(scope),requirements:task.criteria.filter(c=>scope.criterionIds.includes(c.id)),...(compact?{userRequirements:task.requirements??[],qualityIssues:inspectTestSource(path,decode(original),task)}:{}),
    frozenSource:decode(original),testContract:{expectedFailures:red.redExpected??[],scenarios:red.redCaseInventory??[],commandHash:red.commandHash},
    diagnosis:d,actualGreenFailures:evidence,actualRedFailures:red.failureEvidence
  },compact?compactFrozenProposalSchema:frozenProposalSchema)
  guard()
  if(!result?.producer?.agentId||!result.producer.sessionId||result.producer.agentId===review.producer.agentId||result.producer.sessionId===review.producer.sessionId||compare(live,result.fingerprint)!=='same')throw Error('proposal producer or freshness unverified')
  const raw=result.structured
  if(compact&&(!raw||Object.keys(raw).length!==compactFrozenProposalSchema.required.length||!compactFrozenProposalSchema.required.every(k=>Object.hasOwn(raw,k))))throw Error('invalid compact test proposal')
  const value=compact?{...raw,...scope,expectedRed:'Candidate must reproduce the exact required RED failures on the original production stubs; not executed.',expectedGreen:'Candidate must pass the complete preserved inventory on actual GREEN and reject required negative controls; not executed.'}:raw
  if(!value||Object.keys(value).length!==frozenProposalSchema.required.length||!frozenProposalSchema.required.every(k=>Object.hasOwn(value,k))||
    !['pass','blocked'].includes(value.verdict)||!text(value.detail)||value.detail.length>4000||typeof value.replacement!=='string'||
    value.path!==path||!sameList(value.criterionIds,scope.criterionIds)||!sameList(value.testIdentities,scope.testIdentities)||
    ![value.expectedRed,value.expectedGreen].every(v=>typeof v==='string'&&v.length<=2000&&(value.verdict==='blocked'||text(v))))throw Error('invalid frozen test proposal result')
  if(value.verdict==='blocked')throw Error('Testing could not propose a repair: '+value.detail)
  if(!text(value.replacement)||value.replacement.includes('\0')||Buffer.byteLength(value.replacement)>maxCandidateBytes)throw Error('invalid or oversized test replacement')
  if(compact){const issues=inspectTestSource(path,value.replacement,task);if(issues.length)throw Error('Candidate test quality rejected: '+JSON.stringify(issues.slice(0,8)).slice(0,3000))}
  // Retain the source's BOM and newline convention. No decoding repair or
  // arbitrary paths supplied by the model are accepted.
  let replacement=value.replacement.replace(/^\uFEFF/,'').replace(/\r\n|\r/g,'\n')
  if(decode(original).includes('\r\n'))replacement=replacement.replaceAll('\n','\r\n')
  if(decode(original).startsWith('\uFEFF'))replacement='\uFEFF'+replacement
  const candidate=Buffer.from(replacement,'utf8'),candidateHash=sha(candidate)
  if(candidateHash===expectedHash||candidate.length>maxCandidateBytes)throw Error('proposal made no source change or exceeds limit')
  guard()
  if(!readSource(workspace,path,maxSourceBytes).equals(original))throw Error('frozen source changed during proposal')
  const manifest={schemaVersion:1,status:'unverified-proposal',runId,taskId:task.id,checkpointHash:persisted?cp.checkpointHash:null,...(!persisted?{observedOnly:true,frozenTestHash:red.testPatchHash,redWorkspaceFingerprint:red.workspaceFingerprint.tree}:{}),commandHash:red.commandHash,workspaceFingerprint:live.tree,defectSignature:evidence.signature,...scope,expectedHash,candidateHash,verifierIdentity:review.producer.agentId,testingIdentity:result.producer.agentId,diagnosisHash:sha(canonical(d)),evidenceHash:sha(canonical(evidence)),detail:value.detail,expectedRed:value.expectedRed,expectedGreen:value.expectedGreen}
  const saved=persisted?store.saveReviewProposal({manifest,candidate}):saveObservedProposal(workspace,manifest,candidate,assertOwned)
  guard()
  return {...saved,status:'unverified-proposal',candidateHash,path,reason:'candidate saved only; isolated replay and independent acceptance not established'}
}
