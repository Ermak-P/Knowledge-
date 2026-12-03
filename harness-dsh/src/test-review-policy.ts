// Host-neutral policies. No model output can confer write permissions.
// The existing trusted runner and evidence book remain the acceptance oracles.
export const greenDiagnosisSchema={
  type:'object',properties:{
    classification:{type:'string',enum:['production-defect','test-defect','infrastructure','contract-defect','insufficient-evidence']},
    detail:{type:'string'},criterionIds:{type:'array',items:{type:'string'}},
    testIdentities:{type:'array',items:{type:'string'}},
    paths:{type:'array',items:{type:'string'}}
  },required:['classification','detail','criterionIds','testIdentities','paths'],additionalProperties:false
}
const nonblank=v=>typeof v==='string'&&v.trim().length>0
const unique=a=>Array.isArray(a)&&a.every(nonblank)&&new Set(a).size===a.length
// Only a trusted failure of assigned production compilation may be routed
// without an independent review. TRX failure alone cannot distinguish causes.
export function classifyGreen(g,task){
  if(g?.status==='pass')return 'pass'
  if(g?.status!=='fail'||!g.run?.fingerprint?.available||!nonblank(g.run.fingerprint.tree))return 'blocked'
  if(g.failure?.classifier==='compile_failure'&&g.run.classifier==='compile_failure'){
    const errors=g.failure.compileErrors
    return Array.isArray(errors)&&errors.length&&errors.every(e=>task.codingFiles.includes(e.path))?'production-defect':'blocked'
  }
  return g.failure?.classifier==='test_failure'&&g.run.classifier==='test_failure'?'review':'blocked'
}
export function greenDiagnosticInput(g){
  const rows=g.run?.failures
  if(!Array.isArray(rows)||!rows.length||g.run.failed!==rows.length||rows.length>256)return null
  const failures=rows.map(r=>({identity:JSON.stringify([r.source??null,r.storage??null,r.adapter??null,r.framework??null,r.method??null,r.name]),name:r.name,message:r.message,...(r.stackTrace?{stackTrace:r.stackTrace}:{}),...(r.diagnosticTruncated?{diagnosticTruncated:true}:{})}))
  if(failures.some(f=>!nonblank(f.name)||!nonblank(f.message))||new Set(failures.map(f=>f.identity)).size!==failures.length)return null
  const evidence={classifier:g.run.classifier,failures,passed:g.run.passed,failed:g.run.failed,signature:g.failure.signature}
  return JSON.stringify(evidence).length<=64000?evidence:null
}
export function validateGreenDiagnosis(task,evidence,review){
  const d=review?.structured
  if(!d||!greenDiagnosisSchema.properties.classification.enum.includes(d.classification)||!nonblank(d.detail)||d.detail.length>8000)return 'invalid independent GREEN diagnosis'
  if(!unique(d.criterionIds)||!unique(d.testIdentities)||!unique(d.paths))return 'invalid GREEN diagnosis scope'
  if(d.criterionIds.some(id=>!task.criteria.some(c=>c.id===id))||d.testIdentities.some(id=>!evidence.failures.some(f=>f.identity===id)))return 'unknown GREEN diagnosis criterion or failure identity'
  const all=[...task.codingFiles,...task.testFiles]
  if(d.paths.some(p=>!all.includes(p)||!review.observedPaths?.includes(p)))return 'GREEN diagnosis cites unobserved or unassigned source'
  if(d.classification==='contract-defect'&&(!d.criterionIds.length||d.testIdentities.length!==evidence.failures.length))return 'contract defect lacks bound criteria and failures'
  if(['production-defect','test-defect'].includes(d.classification)){
    if(!d.criterionIds.length||!d.paths.length||d.testIdentities.length!==evidence.failures.length)return 'incomplete GREEN diagnosis evidence'
    if(!d.paths.some(p=>(d.classification==='test-defect'?task.testFiles:task.codingFiles).includes(p)))return 'GREEN diagnosis lacks source for claimed owner'
    if(!d.paths.some(p=>task.testFiles.includes(p))||!d.paths.some(p=>task.codingFiles.includes(p)))return 'GREEN diagnosis must compare both test and implementation'
  }
  return null
}
