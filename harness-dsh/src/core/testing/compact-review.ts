import {planAuditReadIssue} from '../planning/requirement-trace.ts'
import {observedProductionRepairPaths} from './repair-scope.ts'
// Ordinary model handoffs carry semantic disposition only. Runner inventory,
// observation paths, source bytes and snapshot identities remain host-owned.
export const compactReviewSchema={
  type:'object',properties:{verdict:{type:'string',enum:['pass','rework','blocked']},detail:{type:'string'},planConflict:{type:'object',properties:{path:{type:'string'},testPath:{type:'string'},laterTaskId:{type:'string'},detail:{type:'string'}},required:['path','testPath','laterTaskId','detail'],additionalProperties:false}},
  required:['verdict','detail'],additionalProperties:false
}
export const compactFinalReviewSchema={...compactReviewSchema,properties:{...compactReviewSchema.properties,issues:{type:'array',items:{type:'object',properties:{taskId:{type:'string'},detail:{type:'string'},regressionTestPath:{type:'string'},productionPaths:{type:'array',items:{type:'string'}}},required:['taskId','detail'],additionalProperties:false}},refactor:{type:'object',properties:{taskId:{type:'string'},detail:{type:'string'},productionPaths:{type:'array',items:{type:'string'}}},required:['taskId','detail','productionPaths'],additionalProperties:false}}}
export const learningFinalReviewSchema={...compactFinalReviewSchema,properties:{...compactFinalReviewSchema.properties,
  learning:{type:'object',properties:{
    user:{type:'array',items:{type:'object',properties:{eventRef:{type:'string'},quote:{type:'string'}},required:['eventRef','quote'],additionalProperties:false}},
    observations:{type:'array',items:{type:'object',properties:{path:{type:'string'},line:{type:'integer'},statement:{type:'string'}},required:['path','line','statement'],additionalProperties:false}}
  },required:['user','observations'],additionalProperties:false}}}
export function compactReviewKind(role,mode){
  if(role==='reviewing')return 'final'
  if(role!=='verification')return null
  if(mode==='scaffold-conflict')return 'final'
  return mode==='plan-coverage'?'plan':['test-coverage','test-repair-review','already-satisfied'].includes(mode)?'coverage':mode==='green-diagnosis'?null:'semantic'
}
const nonempty=(v)=>typeof v==='string'&&v.trim().length>0
export function compactReviewIssue(kind,extra,output,observedPaths){
  if(!output||typeof output!=='object'||Array.isArray(output)||!['pass','rework','blocked'].includes(output.verdict)||!nonempty(output.detail)||Object.keys(output).some(k=>!['verdict','detail',...(kind==='coverage'?['planConflict']:[]),...(kind==='final'?['issues','refactor',...(extra.knowledgeTeaching?['learning']:[])]:[])].includes(k)))return 'Return only verdict and a nonempty detail (issues only for final multi-task repair).'
  if(output.planConflict!==undefined){
    const c=output.planConflict,later=extra.replanCandidates?.find(t=>t.id===c?.laterTaskId)
    if(kind!=='coverage'||output.verdict!=='blocked'||!later||!nonempty(c.detail)||Object.keys(c).some(k=>!['path','testPath','laterTaskId','detail'].includes(k))||!later.codingFiles.includes(c.path)||!/\.cs$/i.test(c.path)||!extra.task?.testFiles.includes(c.testPath)||!/\.cs$/i.test(c.testPath)||![c.path,c.testPath].every(p=>observedPaths?.includes(p)))return 'Plan conflict requires an observed assigned test, observed later-owned production source, exact later task ID and concrete blocked diagnosis.'
  }
  if(kind==='plan')return planAuditReadIssue(extra.requiredPlanReads,output.verdict,observedPaths)
  if(kind==='final'){
    const issues=output.issues??[]
    if(output.refactor!==undefined){
      const r=output.refactor,owner=extra.plan?.find(t=>t.id===r?.taskId)
      if(extra.mode==='scaffold-conflict'||output.verdict!=='pass'||!owner?.tdd||!r||Object.keys(r).some(k=>!['taskId','detail','productionPaths'].includes(k))||!nonempty(r.detail)||!observedProductionRepairPaths([owner],r.productionPaths,observedPaths).length)return 'Optional refactor must name one accepted TDD task, a concrete quality improvement and its exact observed owned production C# paths.'
    }
    if(!Array.isArray(issues)||issues.length>32||issues.some(i=>!i||Object.keys(i).some(k=>!['taskId','detail','regressionTestPath','productionPaths'].includes(k))||!extra.plan?.some(t=>t.id===i.taskId)||!nonempty(i.detail)))return 'Final review issues must name an existing task and a concrete defect.'
    if(issues.some(i=>i.regressionTestPath!==undefined&&(!extra.plan.some(t=>t.id===i.taskId&&t.tdd&&t.testFiles.includes(i.regressionTestPath))||typeof i.regressionTestPath!=='string'||!/\.cs$/i.test(i.regressionTestPath)||!observedPaths?.includes(i.regressionTestPath))))return 'A regression test path must be an observed assigned C# test source of the affected TDD task.'
    if(extra.mode==='scaffold-conflict'){
      if(output.verdict==='pass')return 'A failed compiler check cannot be accepted by review.'
      if(output.verdict==='rework'){
        const issue=issues[0],owner=extra.plan?.find(t=>t.id===issue?.taskId)
        if(issues.length!==1||!owner||owner.id===extra.scaffoldConflict.taskId||issue.regressionTestPath!==undefined||!observedProductionRepairPaths(extra.plan,issue.productionPaths,observedPaths).length||!issue.productionPaths.every(p=>owner.codingFiles.includes(p))||!extra.scaffoldConflict.errors.every(e=>observedPaths?.includes(e.path)))return 'Name one prior owner and read every compiler diagnostic source and exact owned repair path.'
      }else if(issues.length)return 'A blocked compiler diagnosis must not authorize repair.'
    }else if(issues.some(i=>i.productionPaths!==undefined&&(i.regressionTestPath===undefined||!observedProductionRepairPaths(extra.plan??[],i.productionPaths,observedPaths).length)))return 'Production repair paths must be observed assigned production C# files, linked to a regression test.'
    if(output.verdict==='pass'&&issues.length)return 'A pass cannot contain repair issues.'
    if(output.verdict==='rework'&&!issues.length&&extra.plan?.length!==1)return 'For a multi-task repair, name only the affected task IDs and their defects in issues.'
  }
  if(output.verdict==='blocked')return null
  const required=kind==='coverage'?[...(extra.task?.testFiles??[]).filter(p=>/\.cs$/i.test(p)),...(extra.productionReviewPaths??(extra.task?.codingFiles??[]).filter(p=>/\.cs$/i.test(p)))]:kind==='semantic'?(extra.task?.criteria??[]).filter(c=>c.kind==='review').map(c=>c.target):kind==='final'&&output.verdict==='pass'?(extra.changes?.paths??[]):[]
  const transitionPaths=kind==='coverage'?(extra.resumedTestReview?.transitions??[]).map(t=>t.path):[]
  const missing=[...new Set([...required,...transitionPaths])].filter(p=>!observedPaths?.includes(p))
  if(missing.length)return 'Read missing assigned evidence before returning '+output.verdict+': '+JSON.stringify(missing).slice(0,3000)
  return null
}
export function compactReviewHandoff(kind,extra,output,observedPaths){
  const issue=compactReviewIssue(kind,extra,output,observedPaths)
  if(issue)return {issue}
  if(kind==='plan')return {structured:{verdict:output.verdict,findings:output.verdict==='pass'?[]:[{detail:output.detail}]}}
  if(kind==='semantic'&&output.verdict!=='blocked'){
    // Expand only the reviewer's aggregate attestation. Never invent a
    // per-criterion source excerpt, execution witness or test result.
    return {structured:{...output,criteria:extra.task.criteria.filter(c=>c.kind==='review').map(c=>({id:c.id,verdict:output.verdict,detail:output.detail,paths:[c.target]}))}}
  }
  if(kind==='final'){
    const {learning,...verdict}=output
    return {structured:{...verdict,issues:output.issues?.length?output.issues:output.verdict==='rework'?[{taskId:extra.plan[0].id,detail:output.detail}]:[]}}
  }
  return {structured:output}
}
