// External architect contract. IDs and links belong to the host, not the LLM.
const string={type:'string'}
const strings={type:'array',items:string}
const object=(properties,required)=>({type:'object',properties,required,additionalProperties:false})
const enumeration=values=>({type:'string',enum:values})
export const compactPlanSchema=object({
  questions:strings,
  tasks:{type:'array',items:object({
    objective:string,codingFiles:strings,testFiles:strings,tdd:{type:'boolean'},
    refactor:{type:'boolean'},context:{type:'string',description:'Only essential architecture and observed repository facts, maximum 2000 characters.'},
    testFramework:enumeration(['nunit','mstest','xunit']),
    testApi:{type:'array',items:object({path:string,type:string,member:string},['path','type','member'])},
    checks:{type:'array',items:object({
      kind:enumeration(['build','test','file','review']),target:{type:'string',description:'Exactly one repo-relative path. Never join project or source paths with semicolons. Use separate checks.'},
      purpose:{type:'string',description:'Optional technical check or architectural constraint, without repeating expectations.'},
      expectations:{type:'array',items:object({
        quote:{type:'string',description:'Exact distinct excerpt of the user request.'},
        expected:{type:'string',description:'Observable outcome and how this check proves it. Include actual input/output and errors where applicable.'},
        kind:{...enumeration(['behavior','structural']),description:'Optional override. test defaults to behavior; other checks default to structural. Non-TDD behavior can use review.'}
      },['quote','expected'])}
    },['kind','target','expectations'])}
  },['objective','codingFiles','testFiles','tdd','checks'])}
},['tasks'])
export const planConfirmationSchema=object({planId:string},['planId'])
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k)
const record=o=>!!o&&typeof o==='object'&&!Array.isArray(o)
const bounded=(s,max=8000)=>typeof s==='string'&&s.trim().length>0&&s.length<=max
const exact=(o,keys)=>record(o)&&Object.keys(o).every(k=>keys.includes(k))
const kinds=['build','test','file','review']
export function expandCompactPlan(raw,{requireRequirements=true}={}){
  const diagnostics=[]
  const add=(code,path,detail)=>diagnostics.push({code,path,reason:code+' at '+path+': '+detail})
  const invalid=()=>({valid:false,diagnostics})
  if(!exact(raw,['tasks','questions'])||!Array.isArray(raw.tasks)||raw.tasks.length>32){
    add('PLAN_COMPACT_SHAPE','tasks','return the compact tasks/checks contract; no internal IDs, criteria or covers');return invalid()
  }
  if(own(raw,'questions')&&(!Array.isArray(raw.questions)||raw.questions.length>10||raw.questions.some(q=>!bounded(q,2000)))){
    add('PLAN_QUESTIONS','questions','invalid clarification questions');return invalid()
  }
  if(raw.questions?.length){
    if(raw.tasks.length){add('PLAN_MIXED_OUTPUT','tasks','return questions or tasks, not both');return invalid()}
    return {valid:true,diagnostics,raw:{tasks:[],questions:[...raw.questions]}}
  }
  if(!raw.tasks.length){add('PLAN_TASKS','tasks','provide at least one complete delivery task');return invalid()}
  const tasks=[],locations=new Map()
  for(const [i,t] of raw.tasks.entries()){
    const path='tasks['+i+']'
    if(!exact(t,['objective','codingFiles','testFiles','tdd','refactor','context','testFramework','testApi','checks'])){
      add('PLAN_COMPACT_TASK',path,'use objective, file scopes, tdd and checks; do not generate internal IDs or lifecycle stages');continue
    }
    if(!Array.isArray(t.checks)||!t.checks.length||t.checks.length>32){
      add('PLAN_COMPACT_CHECKS',path+'.checks','provide 1–32 build/test/file/review checks with expectations');continue
    }
    const {checks,...rest}=t
    const requirements=[],criteria=[],counts=new Map()
    let expectationsMalformed=false
    for(const [j,c] of checks.entries()){
      const field=path+'.checks['+j+']'
      if(!exact(c,['kind','target','purpose','expectations'])||!kinds.includes(c.kind)||!bounded(c.target,4000)){
        add('PLAN_COMPACT_CHECK',field,'invalid check kind/target or unexpected property');continue
      }
      if(/[;\r\n]/.test(c.target)){add('PLAN_COMPACT_TARGET',field+'.target','one check targets one path; use separate checks instead of joining paths');continue}
      if(!Array.isArray(c.expectations)||c.expectations.length>128){
        add('PLAN_COMPACT_EXPECTATIONS',field+'.expectations','expectations must be an array (empty only for technical checks)');expectationsMalformed=true;continue
      }
      if(c.purpose!==undefined&&!bounded(c.purpose)){add('PLAN_COMPACT_PURPOSE',field+'.purpose','invalid technical purpose');continue}
      const count=(counts.get(c.kind)??0)+1;counts.set(c.kind,count)
      const id=c.kind+(count===1?'':'-'+count),covers=[],descriptions=[]
      for(const [k,row] of c.expectations.entries()){
        const at=field+'.expectations['+k+']'
        if(!exact(row,['quote','expected','kind'])||!bounded(row.quote,4000)||!bounded(row.expected,4000)||row.kind!==undefined&&!['behavior','structural'].includes(row.kind)){
          add('PLAN_COMPACT_EXPECTATION',at,'each expectation needs an exact quote and a concrete expected outcome');expectationsMalformed=true;continue
        }
        const kind=row.kind??(c.kind==='test'?'behavior':'structural')
        if(kind==='behavior'&&c.kind!=='test'&&(t.tdd||c.kind!=='review')||kind==='structural'&&c.kind==='test'){
          add('PLAN_COMPACT_EXPECTATION_KIND',at,'behavior belongs to test (or non-TDD review); structural expectations belong to build/file/review');continue
        }
        const reqId='R'+(requirements.length+1)
        locations.set(path+'.requirements['+requirements.length+']',at)
        locations.set(path+'.requirements.'+reqId,at)
        requirements.push({id:reqId,quote:row.quote,description:row.expected,kind})
        covers.push(reqId);descriptions.push(row.expected)
      }
      const desc=c.purpose??(descriptions.length?descriptions.join('; '):c.kind+' '+c.target)
      locations.set(path+'.criteria['+criteria.length+']',field)
      criteria.push({id,kind:c.kind,target:c.target,desc,...(covers.length?{covers}:{}),...(c.kind==='review'&&c.expectations.some(row=>row?.kind==='behavior')?{coverage:'behavior'}:{})})
    }
    if(!expectationsMalformed&&requireRequirements&&!requirements.length&&!diagnostics.some(d=>d.path.startsWith(path+'.checks[')))add('PLAN_COMPACT_REQUIREMENTS',path+'.checks','attach the actual user requirements to the relevant checks; one delivery task includes its own build and tests')
    if(requirements.length>128)add('PLAN_COMPACT_REQUIREMENTS',path+'.checks','too many requirements; split into coherent delivery tasks')
    tasks.push({...rest,id:'task-'+(i+1),criteria,...(requirements.length?{requirements}:{})})
  }
  return diagnostics.length?invalid():{valid:true,diagnostics,raw:{tasks},locations}
}


// Formal validation is still performed against the full trusted internal
// contract. Translate its paths back to the fields Planning actually owns.
export function compactDiagnostics(result,expanded){
  if(result.valid||!Array.isArray(result.diagnostics))return result
  const seen=new Set(),diagnostics=[]
  for(const d of result.diagnostics){
    const original=d.path??'tasks'
    let path=original
    for(const [from,to] of expanded.locations??[]){
      if(path===from||path.startsWith(from+'.')){
        const suffix=path.slice(from.length)
        path=to+suffix.replace(/^\.description$/,'.expected').replace(/^\.desc$/,'.purpose')
        break
      }
    }
    path=path.replace(/^(tasks\[\d+\])\.requirements$/,'$1.checks').replace(/^(tasks\[\d+\])\.criteria$/,'$1.checks')
    const reason=typeof d.reason==='string'&&original!==path?d.reason.replace(d.code+' at '+original+':',d.code+' at '+path+':'):d.reason
    const key=JSON.stringify([d.code,path,reason])
    if(seen.has(key))continue
    seen.add(key);diagnostics.push({...d,path,reason})
  }
  return {...result,diagnostics}
}
