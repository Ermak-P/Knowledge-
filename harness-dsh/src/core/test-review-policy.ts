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

// Pre-freeze review requires both a positive witness and a counterexample.
// Actual RED caused by a scaffold exception does not establish that a
// correct implementation can satisfy a test's own setup and assertions.
const verdicts=['pass','rework','blocked']
export const coverageAuditSchema=record({
  verdict:enumeration(verdicts),detail:stringSchema,
  tests:{type:'array',items:record({id:stringSchema,verdict:enumeration(verdicts),positive:stringSchema,negative:stringSchema,anchors})},
  criteria:{type:'array',items:record({id:stringSchema,status:enumeration(['covered','structural','gap','blocked']),testIds:strings,detail:stringSchema})}
})
const ordered=(a,b)=>a<b?-1:a>b?1:0
// NUnit can put the entire parameterized display name in TestMethod.name.
// Normalize only a qualified method plus matching, verbatim display suffix.
// Raw runner identities remain untouched for RED, GREEN and regression checks.
export function coverageMethod(row){
  const method=nonblank(row?.method)?row.method:row?.name
  if(typeof method!=='string')return {method}
  const match=/^((?:[A-Za-z_]\w*\.)+[A-Za-z_]\w*)(\([\s\S]*\))$/.exec(method)
  if(!match)return {method}
  const short=match[1].split('.').at(-1)+match[2]
  if(row.name!==short&&row.name!==method)return {method}
  return {method:match[1],parameterized:true}
}
export function coverageAuditInput(task,red){
  const evidence=red?.failureEvidence
  if(!Array.isArray(evidence?.groups)||!evidence.groups.length||!Number.isSafeInteger(evidence.failed)||evidence.failed<1)return null
  const methods=new Map(),identities=new Set()
  for(const g of evidence.groups){
    if(!nonblank(g.message)||!Array.isArray(g.tests)||!g.tests.length)return null
    for(const row of g.tests){
      if(!nonblank(row?.name)||row.diagnosticTruncated===true)return null
      const identity=JSON.stringify([row.source??null,row.storage??null,row.adapter??null,row.framework??null,row.method??null,row.name])
      if(identities.has(identity))return null
      identities.add(identity)
      const {method,parameterized}=coverageMethod(row)
      const key=JSON.stringify([row.source??null,row.storage??null,row.adapter??null,row.framework??null,method])
      const entry=methods.get(key)??{method,cases:0,caseNames:[],parameterized:false}
      entry.cases++;entry.caseNames.push(row.name);entry.parameterized||=parameterized===true
      methods.set(key,entry)
    }
  }
  if(identities.size!==evidence.failed||methods.size>256)return null
  const tests=[...methods].sort(([a,x],[b,y])=>ordered(x.method,y.method)||ordered(a,b)).map(([,entry],i)=>({id:'T'+(i+1),method:entry.method,cases:entry.cases,...(entry.parameterized?{caseNames:entry.caseNames.sort(ordered)}:{})}))
  const explicit=Array.isArray(task.requirements)&&task.requirements.length>0
  const requirementCriteria=explicit?task.requirements.filter(r=>r.kind==='behavior').map(r=>({id:'req:'+r.id,requirementId:r.id,description:r.description,quote:r.quote,coverage:'behavior',checkIds:task.criteria.filter(c=>c.kind==='test'&&c.covers?.includes(r.id)).map(c=>c.id)})):[]
  const reviewCriteria=task.criteria.filter(c=>c.kind==='review'&&(!explicit||c.coverage==='behavior')).map(c=>({id:c.id,target:c.target,coverage:c.coverage??(/\.cs$/i.test(c.target)?'behavior':'structural')}))
  return {tests,criteria:[...requirementCriteria,...reviewCriteria],caseCount:identities.size}
}
export function validateCoverageAudit(task,input,review,readSource){
  const d=review?.structured
  if(!input||!exactKeys(d,coverageAuditSchema.required)||!verdicts.includes(d.verdict)||!bounded(d.detail,4000)||!Array.isArray(d.tests)||!Array.isArray(d.criteria))return 'invalid structured RED coverage audit'
  if(!exactInventory(d.tests.map(x=>x?.id),input.tests.map(x=>x.id))||!exactInventory(d.criteria.map(x=>x?.id),input.criteria.map(x=>x.id)))return 'RED coverage audit omitted, duplicated or invented a test or criterion'
  const check=sourceAnchorValidator(task,review,readSource),byTest=new Map()
  for(const row of d.tests){
    if(!exactKeys(row,['id','verdict','positive','negative','anchors'])||!verdicts.includes(row.verdict)||!bounded(row.positive)||!bounded(row.negative))return 'invalid RED test witness: '+row.id
    const invalid=check(row.anchors)
    if(invalid)return invalid
    if(row.verdict==='pass'){
      const expected=input.tests.find(t=>t.id===row.id),name=expected.method.split('.').at(-1)
      const testAnchors=row.anchors.filter(a=>task.testFiles.includes(a.path)&&/\.cs$/i.test(a.path))
      if(!testAnchors.length)return 'RED witness lacks actual assigned test source: '+row.id
      // For ordinary named C# methods, cite the method itself. Unknown
      // display-name conventions are not guessed from a test label.
      if(/^[A-Za-z_]\w*$/.test(name)&&expected.method.includes('.')&&!testAnchors.some(a=>new RegExp('\\b'+name+'\\b').test(a.excerpt)))return 'RED witness does not cite its test method: '+row.id
    }
    byTest.set(row.id,row.verdict)
  }
  for(const row of d.criteria){
    if(!exactKeys(row,['id','status','testIds','detail'])||!['covered','structural','gap','blocked'].includes(row.status)||!bounded(row.detail)||!unique(row.testIds)||row.testIds.some(id=>!byTest.has(id)))return 'invalid RED criterion witness: '+row.id
    const criterion=input.criteria.find(c=>c.id===row.id)
    if(row.status==='covered'&&(!row.testIds.length||row.testIds.some(id=>byTest.get(id)!=='pass')))return 'RED criterion lacks passing witnesses: '+row.id
    if(row.status==='structural'&&(row.testIds.length||criterion.coverage==='behavior'||task.testFiles.includes(criterion.target)&&/\.cs$/i.test(criterion.target)))return 'behavioral/test coverage criterion cannot be waived as structural: '+row.id
  }
  const overall=d.tests.some(t=>t.verdict==='blocked')||d.criteria.some(c=>c.status==='blocked')?'blocked':d.tests.some(t=>t.verdict==='rework')||d.criteria.some(c=>c.status==='gap')?'rework':'pass'
  return overall===d.verdict?null:'RED coverage audit overall verdict contradicts its witnesses'
}


export function authorCoverageInventory(task,run){
  if(!task.tdd||!task.requirements?.some(r=>r.kind==='behavior'))return null
  if(!Array.isArray(run?.failures)||!run.failures.length)return null
  // Use actual complete failed rows, never the model's expectedFailures.
  const groups=run.failures.map(row=>({message:row.message,tests:[row]}))
  return coverageAuditInput(task,{failureEvidence:{failed:run.failures.length,groups}})
}
// The author reports semantic coverage only. Runner identities and source
// evidence are retained by Harness; independent coverageAuditSchema review
// still verifies the detailed source witnesses before the suite is frozen.
export const compactAuthorCoverageSchema=record({
  checkedTestIds:strings,
  criteria:{type:'array',items:record({id:stringSchema,testIds:strings,positive:stringSchema,negative:stringSchema})}
})
export function compactAuthorCoverageIssue(input,coverage){
  if(!exactKeys(coverage,compactAuthorCoverageSchema.required)||!Array.isArray(coverage.criteria))return 'Invalid compact coverage self-review'
  const ids=input.tests.map(t=>t.id)
  if(!exactInventory(coverage.checkedTestIds,ids)||!exactInventory(coverage.criteria.map(c=>c?.id),input.criteria.map(c=>c.id)))return 'Compact coverage self-review omitted, duplicated or invented a test or criterion'
  for(const c of coverage.criteria){
    if(!exactKeys(c,['id','testIds','positive','negative'])||!unique(c.testIds)||!c.testIds.length||c.testIds.some(id=>!ids.includes(id))||!bounded(c.positive,600)||!bounded(c.negative,600))return 'Missing or invalid behavioral witness for '+c.id
  }
  return null
}
export function authorCoverageIssue(task,run,coverage,readSource,compactCoverage){
  if(!task.tdd||!task.requirements?.some(r=>r.kind==='behavior'))return null
  const input=authorCoverageInventory(task,run)
  if(!input)return 'Complete executed RED coverage inventory unavailable'
  if(compactCoverage!==undefined)return compactAuthorCoverageIssue(input,compactCoverage)
  if(!coverage)return 'Return coverage self-review as compactCoverage using authorCoverageInventory: all T ids, each requirement/review id, actual testIds and brief correct/violating behavior. Do not copy TRX names or source anchors.'
  if(coverage.verdict!=='pass')return 'Fix the uncovered requirements or test oracle defects before claiming pass.'
  if(typeof readSource!=='function')return 'Author coverage source verification unavailable'
  return validateCoverageAudit(task,input,{structured:coverage,observedPaths:[...task.testFiles,...task.codingFiles]},readSource)
}


export const compactGreenDiagnosisSchema={type:'object',properties:{
  classification:enumeration(classifications),detail:stringSchema,
  locations:{type:'array',items:record({path:stringSchema,line:{type:'integer'}})},repairPath:stringSchema
},required:['classification','detail'],additionalProperties:false}

export function compactGreenEligible(task,evidence){
  return task.criteria.filter(c=>c.kind==='test').length===1&&Array.isArray(evidence?.failures)&&evidence.failures.length>0&&evidence.failed===evidence.failures.length
}
export function compactGreenDiagnosis(task,evidence,review,readSource){
  const d=review?.structured,fail=error=>({error})
  if(!compactGreenEligible(task,evidence)||!d||Object.keys(d).some(k=>!['classification','detail','locations','repairPath'].includes(k))||!classifications.includes(d.classification)||!bounded(d.detail,4000))return fail('Return classification and brief detail; do not copy diagnostics or criterion IDs.')
  const requiresSource=['production-defect','test-defect','contract-defect'].includes(d.classification)
  const allowed=new Set([...task.testFiles,...task.codingFiles]),loc=d.locations??[],paths=new Set(),anchors=[]
  if(!Array.isArray(loc)||loc.length>16)return fail('Return at most 16 source locations.')
  for(const a of loc){
    if(!exactKeys(a,['path','line'])||!allowed.has(a.path)||!review.observedPaths?.includes(a.path)||!Number.isSafeInteger(a.line)||a.line<1)return fail('Cite actual read assigned source path and line.')
    try{
      const src=readSource(a.path),excerpt=typeof src==='string'&&src.length<=2*1024*1024?src.split(/\r\n|\r|\n/)[a.line-1]?.trim().slice(0,512):null
      if(!excerpt||anchors.some(x=>x.path===a.path&&x.line===a.line))return fail('Empty or duplicate source location: '+a.path+':'+a.line)
      paths.add(a.path);anchors.push({...a,excerpt})
    }catch{return fail('Source unavailable: '+a.path)}
  }
  if(requiresSource&&(evidence.failures.some(f=>f.diagnosticTruncated)||!anchors.some(a=>task.testFiles.includes(a.path))||!anchors.some(a=>task.codingFiles.includes(a.path))))return fail('A defect classification needs complete runner diagnostics and observed locations on both test and production sides.')
  if(d.classification==='test-defect'){
    if(!task.testFiles.includes(d.repairPath)||!/\.cs$/i.test(d.repairPath)||!paths.has(d.repairPath))return fail('Test defect requires one cited assigned C# test repair path.')
  }else if(d.repairPath)return fail('Only test-defect may nominate a repair path.')
  const structured={classification:d.classification,detail:d.detail,criterionIds:requiresSource?task.criteria.filter(c=>c.kind==='test').map(c=>c.id):[],testIdentities:evidence.failures.map(f=>f.identity),paths:[...paths],repairPaths:d.classification==='test-defect'?[d.repairPath]:[],anchors}
  const invalid=validateGreenDiagnosis(task,evidence,{...review,structured})
  return invalid?fail(invalid):{structured}
}
