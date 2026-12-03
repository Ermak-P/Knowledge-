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

// Host-bound reviews distinguish observations from model interpretations.
// They still do not confer authority to modify frozen tests.
const stringSchema={type:'string'}
const strings={type:'array',items:stringSchema}
const record=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false})
const enumeration=values=>({type:'string',enum:values})
const classifications=greenDiagnosisSchema.properties.classification.enum
const anchorSchema=record({path:stringSchema,line:{type:'integer'},excerpt:stringSchema})
const anchors={type:'array',items:anchorSchema}
const bounded=(v,max=1200)=>nonblank(v)&&v.length<=max
const exactKeys=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k))
const exactInventory=(actual,required)=>unique(actual)&&actual.length===required.length&&actual.every(id=>required.includes(id))
export const groundedGreenDiagnosisSchema=record({
  classification:enumeration(classifications),detail:stringSchema,
  analyses:{type:'array',items:record({failureIds:strings,diagnostic:stringSchema,classification:enumeration(classifications),criterionIds:strings,anchors,repairPath:stringSchema,detail:stringSchema})}
})
export function groundedGreenInput(evidence){
  if(!Array.isArray(evidence?.failures)||!evidence.failures.length)return null
  return evidence.failures.map((f,i)=>({id:'F'+(i+1),identity:f.identity,name:f.name,diagnostic:f.message.slice(0,1200),
    truncated:f.diagnosticTruncated===true||f.message.length>1200}))
}
function sourceAnchorValidator(task,review,readSource){
  const paths=new Set([...task.testFiles,...task.codingFiles]),cache=new Map()
  return list=>{
    if(!Array.isArray(list)||list.length>32)return 'invalid source anchor inventory'
    const seen=new Set()
    for(const a of list){
      if(!exactKeys(a,['path','line','excerpt'])||!paths.has(a.path)||!review.observedPaths?.includes(a.path)||!Number.isSafeInteger(a.line)||a.line<1||!bounded(a.excerpt,512)||/[\r\n]/.test(a.excerpt))return 'unobserved or invalid source anchor'
      const key=JSON.stringify([a.path,a.line,a.excerpt])
      if(seen.has(key))return 'duplicate source anchor'
      seen.add(key)
      try{
        if(!cache.has(a.path)){
          const raw=readSource(a.path)
          if(typeof raw!=='string'||raw.length>2*1024*1024)return 'source anchor unavailable: '+a.path
          cache.set(a.path,raw.split(/\r\n|\n|\r/))
        }
        if(!cache.get(a.path)[a.line-1]?.includes(a.excerpt))return 'source anchor does not match current source: '+a.path+':'+a.line
      }catch{return 'source anchor unavailable: '+a.path}
    }
    return null
  }
}
export function validateGroundedGreenDiagnosis(task,evidence,input,review,readSource){
  const d=review?.structured,fail=error=>({error})
  if(!input||!exactKeys(d,groundedGreenDiagnosisSchema.required)||!classifications.includes(d.classification)||!bounded(d.detail,4000)||!Array.isArray(d.analyses)||!d.analyses.length||d.analyses.length>input.length)return fail('invalid structured GREEN diagnosis')
  const check=sourceAnchorValidator(task,review,readSource),seen=[],paths=new Set(),criteria=new Set(),repairPaths=new Set()
  for(const a of d.analyses){
    if(!exactKeys(a,['failureIds','diagnostic','classification','criterionIds','anchors','repairPath','detail'])||!unique(a.failureIds)||!a.failureIds.length||!classifications.includes(a.classification)||!bounded(a.detail)||!unique(a.criterionIds)||a.criterionIds.some(id=>!task.criteria.some(c=>c.id===id))||typeof a.repairPath!=='string')return fail('invalid GREEN failure analysis')
    const rows=a.failureIds.map(id=>input.find(r=>r.id===id))
    if(rows.some(r=>!r||r.diagnostic!==a.diagnostic))return fail('GREEN analysis changed the observed diagnostic')
    seen.push(...a.failureIds)
    const invalid=check(a.anchors)
    if(invalid)return fail(invalid)
    if(['production-defect','test-defect','contract-defect'].includes(a.classification)){
      if(rows.some(r=>r.truncated)||!a.criterionIds.length||!a.anchors.some(v=>task.testFiles.includes(v.path))||!a.anchors.some(v=>task.codingFiles.includes(v.path)))return fail('GREEN defect lacks complete observed diagnostic and both source sides')
    }
    if(a.classification==='test-defect'){
      if(!task.testFiles.includes(a.repairPath)||!a.repairPath.toLowerCase().endsWith('.cs')||!a.anchors.some(v=>v.path===a.repairPath))return fail('GREEN test defect has no observed assigned repair source')
      repairPaths.add(a.repairPath)
    }else if(a.repairPath!=='')return fail('non-test defect cannot nominate a test repair path')
    for(const v of a.anchors)paths.add(v.path)
    for(const id of a.criterionIds)criteria.add(id)
  }
  if(!exactInventory(seen,input.map(r=>r.id)))return fail('GREEN diagnosis omitted, duplicated or invented a failure')
  const kinds=new Set(d.analyses.map(a=>a.classification)),overall=kinds.size===1?[...kinds][0]:'insufficient-evidence'
  if(d.classification!==overall)return fail('GREEN overall diagnosis contradicts per-failure classifications')
  // Derive identity and path sets from checked anchors and actual TRX rows.
  const structured={classification:overall,detail:d.detail,criterionIds:[...criteria],testIdentities:evidence.failures.map(r=>r.identity),paths:[...paths],repairPaths:overall==='test-defect'?[...repairPaths]:[],analyses:d.analyses}
  const invalid=validateGreenDiagnosis(task,evidence,{...review,structured})
  return invalid?fail(invalid):{structured}
}
