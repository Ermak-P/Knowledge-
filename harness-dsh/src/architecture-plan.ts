import {normalizePlanPath,PlanScopeError,planningDiagnostic,validateDirectTestApis} from './planning-boundary.ts'
import {freeze} from './plan-validator.ts'

const str={type:'string'},strings={type:'array',items:str},bool={type:'boolean'}
const object=(properties,required)=>({type:'object',properties,required,additionalProperties:false})
const list=values=>({type:'string',enum:values})
export const architecturePlanSchema=object({
  questions:strings,
  tasks:{type:'array',items:object({
    objective:str,
    codingFiles:strings,
    testRoots:{...strings,description:'Repository-relative directories in which Testing may select and create test files. No filenames or commands required. Empty for work not requiring executable tests.'},
    sharedFiles:{...strings,description:'Existing .sln files where the agents must register their own projects. Other build/config changes have one explicit owner and must be inside the validated plan.'},
    refactor:bool,
    testApi:{type:'array',description:'Architectural public callable API for required behavior, including interaction boundary for new console apps. Not test cases or commands.',items:object({path:str,type:str,member:str},['path','type','member'])},
    context:{type:'string',description:'Essential architecture, public API/interaction contracts and observed project conventions. No test commands or framework selection.'},
    requirements:{type:'array',items:object({
      quote:{type:'string',description:'Exact excerpt of the original user request.'},
      expected:{type:'string',description:'Required observable behavior or structural result, not a test procedure.'},
      kind:list(['behavior','structural'])
    },['quote','expected','kind'])}
  },['objective','codingFiles','testRoots','sharedFiles','requirements'])}
},['tasks'])
export const testingPreparationSchema=object({
  verdict:list(['pass','blocked']),detail:str,
  testFiles:{...strings,description:'Exact authored test files to create or change, within architect-approved testRoots.'},
  testTarget:{type:'string',description:'Exact .csproj selected for dotnet test. Empty only for work without executable tests.'},
  buildTargets:{...strings,description:'Exact .csproj or solution paths for controlled dotnet build. Include affected production .csproj files. A separate test project build is optional because controlled dotnet test builds it; a solution can be an additional final check.'},
  testFramework:list(['nunit'])
},['verdict','detail','testFiles','testTarget','buildTargets'])
const isObject=x=>!!x&&typeof x==='object'&&!Array.isArray(x)
const exact=(x,keys)=>isObject(x)&&Object.keys(x).every(k=>keys.includes(k))
const text=(x,n=4000)=>typeof x==='string'&&!!x.trim()&&x.length<=n
const key=p=>p.replaceAll('\\','/').toLowerCase()
const beneath=(p,dir)=>key(p).startsWith(key(dir)+'/')
const dir=p=>p.split('/').slice(0,-1).join('/')
const cs=p=>/\.csproj$/i.test(p)
const sln=p=>/\.sln$/i.test(p)
const control=p=>/(?:^|\/)(?:Directory\.Build\..*|Directory\.Packages\.props|global\.json|NuGet\.Config|\.gitignore|\.gitattributes|\.gitmodules|[^/]*\.(?:props|targets|runsettings|sln|slnx))$/i.test(p)
export const requiresExecutableTests=t=>t.tdd||t.codingFiles.some(p=>/\.(cs|csproj)$/i.test(p))
export const needsTestPreparation=t=>requiresExecutableTests(t)||t.testRoots.length>0
// Only the host policy and an explicit direct-user opt-out determine TDD.
// Configuration/project-only work does not require a fabricated RED.
export function selectTdd(codingFiles,{request='',tddMode='auto'}={}){
  if(!['auto','off'].includes(tddMode))throw Error('invalid tddMode')
  if(tddMode==='off'||/^\s*TDD:[ \t]*OFF[ \t]*(?:\r?\n|$)/i.test(request))return false
  return codingFiles.some(p=>/\.cs$/i.test(p))
}
function collector(){
  const diagnostics=[]
  const add=(code,path,detail)=>diagnostics.push({code,path,reason:code+' at '+path+': '+detail})
  const paths=(value,path,max=100)=>{
    if(!Array.isArray(value)||value.length>max){add('PLAN_ARCH_PATHS',path,'expected bounded array of exact repository-relative paths');return []}
    const out=[]
    for(const [i,p] of value.entries()){
      try{
        const n=normalizePlanPath(p)
        if(/[;*?<>|"'$&!%^\x60]/.test(n)||n.startsWith('/')||n.split('/').some(part=>/^(?:\.git|\.harness|\.knowledge|\.dsh|bin|obj|node_modules)$/i.test(part)))throw Error('unsafe or joined path')
        if(out.some(old=>key(old)===key(n)))throw Error('duplicate path')
        out.push(n)
      }catch(e){add('PLAN_PATH',path+'['+i+']',String(e.message))}
    }
    return out
  }
  return {diagnostics,add,paths}
}
// Architecture-only output never grants writes or creates a test/build criterion.
// Revalidate the same shape on approval/resume; no author-selected runtime inputs.
export function validateArchitecture(raw,{request,requireRequirements=true,internal=false,scope,tddMode='auto'}={}){
  const {diagnostics,add,paths}=collector()
  const bad=()=>({valid:false,diagnostics})
  if(!exact(raw,['tasks','questions'])||!Array.isArray(raw.tasks)||raw.tasks.length>32){add('PLAN_ARCH_SHAPE','tasks','return architecture tasks, not checks, IDs, or testing commands');return bad()}
  if(raw.questions!==undefined&&(!Array.isArray(raw.questions)||raw.questions.length>10||raw.questions.some(q=>!text(q,2000)))){add('PLAN_QUESTIONS','questions','invalid clarification');return bad()}
  if(raw.questions?.length){if(raw.tasks.length){add('PLAN_MIXED_OUTPUT','tasks','questions or tasks, not both');return bad()}return {valid:true,diagnostics,clarification:true}}
  if(!raw.tasks.length){add('PLAN_TASKS','tasks','provide at least one delivery task');return bad()}
  const tasks=[]
  let earlierExecutable=false
  for(const [i,t] of raw.tasks.entries()){
    const field='tasks['+i+']'
    const keys=['objective','codingFiles','testRoots','sharedFiles','refactor','context','requirements','testApi']
    if(!exact(t,internal?[...keys,'id','architectureOnly','criteria','testFiles','tdd']:keys)){add('PLAN_ARCH_TASK',field,'use architecture and requirements only; Testing selects test files, framework and commands');continue}
    if(internal&&(t.architectureOnly!==true||t.id!=='task-'+(i+1)||!Array.isArray(t.criteria)||t.criteria.length||!Array.isArray(t.testFiles)||t.testFiles.length)){add('PLAN_ARCH_TASK',field,'invalid saved architectural contract');continue}
    if(!text(t.objective,8000))add('PLAN_OBJECTIVE',field+'.objective','missing objective')
    if(t.context!==undefined&&!text(t.context,2000))add('PLAN_CONTEXT',field+'.context','essential architecture and observed repository facts, at most 2000 characters')
    const codingFiles=paths(t.codingFiles,field+'.codingFiles'),testRoots=paths(t.testRoots,field+'.testRoots',16),sharedFiles=paths(t.sharedFiles,field+'.sharedFiles',8)
    const tdd=selectTdd(codingFiles,{request,tddMode})
    if(internal&&t.tdd!==tdd)add('PLAN_TDD_POLICY',field+'.tdd','saved plan no longer matches host TDD policy; start a new run')
    if(t.refactor!==undefined&&(typeof t.refactor!=='boolean'||t.refactor&&!tdd))add('PLAN_REFACTOR',field+'.refactor','optional post-GREEN refactor requires host-selected TDD')
    if(!codingFiles.length)add('PLAN_ARCH_PRODUCTION',field+'.codingFiles','no production or owned configuration file specified')
    if(sharedFiles.some(p=>!sln(p)))add('PLAN_SHARED_KIND',field+'.sharedFiles','shared registration supports existing .sln files only; assign other configuration files to one owner')
    if(sharedFiles.some(p=>codingFiles.some(c=>key(c)===key(p))))add('PLAN_SHARED_SCOPE',field+'.sharedFiles','list a shared solution only here, not in codingFiles')
    if(testRoots.some(root=>codingFiles.some(p=>beneath(p,root)||key(p)===key(root))))add('PLAN_TEST_ROOT',field+'.testRoots','test directory overlaps authored production files')
    if(testRoots.some(root=>codingFiles.filter(cs).some(p=>!dir(p)||key(root)===key(dir(p))||beneath(root,dir(p))||beneath(dir(p),root))))add('PLAN_TEST_ROOT',field+'.testRoots','test project directories must not contain or be contained in production project directories')
    if((sharedFiles.length||codingFiles.some(control))&&earlierExecutable)add('PLAN_SHARED_AFTER_FREEZE',field+'.sharedFiles','solution changes must finish before the first frozen RED; keep shared registrations in the first delivery or separate the runs')
    const requirements=[],byQuote=new Map()
    if(!Array.isArray(t.requirements)||t.requirements.length>128||requireRequirements&&!t.requirements.length)add('PLAN_REQUIREMENTS',field+'.requirements','declare material user requirements once, without test mappings')
    else for(const [j,row] of t.requirements.entries()){
      const at=field+'.requirements['+j+']',expected=internal?row?.description:row?.expected
      if(!exact(row,internal?['id','quote','description','kind']:['quote','expected','kind'])||!text(row.quote)||!text(expected)||!['behavior','structural'].includes(row.kind)){add('PLAN_REQUIREMENT',at,'each requirement needs a verbatim quote, observable expected result and kind');continue}
      if(typeof request==='string'&&!request.includes(row.quote)){add('PLAN_REQUIREMENT_QUOTE',at+'.quote','not an exact excerpt of the request');continue}
      const old=byQuote.get(row.quote)
      if(old){
        if(old.kind!==row.kind){add('PLAN_REQUIREMENT_KIND',at,'same quote has conflicting behavioral/structural classifications');continue}
        if(old.description!==expected){const merged=old.description+'\n'+expected;if(merged.length>4000)add('PLAN_REQUIREMENT_DESCRIPTION',at,'combined expectation too long');else old.description=merged}
        continue
      }
      const req={id:'R'+(requirements.length+1),quote:row.quote,description:expected,kind:row.kind}
      byQuote.set(row.quote,req);requirements.push(req)
    }
    let testApi
    try{testApi=validateDirectTestApis({...t,codingFiles},field)}catch(error){add('PLAN_TEST_API',field+'.testApi',String(error.message??error))}
    // Require a callable boundary for explicitly requested new console
    // applications, not arbitrary edits to legacy executables.
    const newConsole=tdd&&/\b(?:new|create|add|implement|build)\b[^.\n]{0,100}\bconsole\s+(?:application|app|program)\b|(?:созда\p{L}*|нов\p{L}*|реализ\p{L}*)[^.\n]{0,100}консольн\p{L}*\s+приложен/iu.test([request,t.objective,...requirements.map(r=>r.quote)].join('\n'))
      &&codingFiles.some(p=>/\.csproj$/i.test(p))&&requirements.some(r=>r.kind==='behavior')
    if(newConsole&&(!testApi?.length||testApi.every(api=>api.member==='Main')))add('PLAN_INTERACTION_API',field+'.testApi','Declare a public callable interaction boundary other than Main (e.g. Run with input/output). Cover input, dispatch, result and errors; Main is a thin adapter. Testing owns test design.')
    const task={id:'task-'+(i+1),architectureOnly:true,objective:t.objective,codingFiles,testRoots,sharedFiles,tdd,...(t.refactor!==undefined?{refactor:t.refactor}:{}),requirements,testFiles:[],criteria:[],...(testApi!==undefined?{testApi}:{}),...(t.context?{context:t.context}: {})}
    if(requiresExecutableTests(task)&&!testRoots.length)add('PLAN_TEST_ROOT',field+'.testRoots','authorize a suitable test directory; Testing chooses actual project and files')
    earlierExecutable ||= tdd
    tasks.push(task)
  }
  const sharedOwners=new Set(tasks.flatMap(t=>t.sharedFiles).map(key))
  for(const task of tasks)for(const p of task.codingFiles)if(sharedOwners.has(key(p)))add('PLAN_SHARED_SCOPE',task.id+'.codingFiles','shared solution must not also be an exclusive production file: '+p)
  if(diagnostics.length)return bad()
  try{scope?.(tasks)}catch(e){if(!(e instanceof PlanScopeError))throw e;return {valid:false,diagnostics:e.diagnostics??[planningDiagnostic(e)]}}
  return {valid:true,diagnostics,plan:freeze(tasks)}
}
// Testing returns a concrete verification proposal. Harness alone constructs
// executable criteria and covers links, never arbitrary command fragments.
export function materializeExecutionTask(task,proposal,{productionTargets=[],requireRequirements=true}={}){
  const {diagnostics,add,paths}=collector(),field='tasks.'+task.id
  const bad=()=>({valid:false,diagnostics})
  const required=requiresExecutableTests(task)
  if(!required&&proposal===null)proposal={verdict:'pass',detail:'No executable test scope',testFiles:[],testTarget:'',buildTargets:[]}
  if(!exact(proposal,['verdict','detail','testFiles','testTarget','buildTargets','testFramework'])||proposal.verdict!=='pass'||!text(proposal.detail)){add('TEST_PREPARATION',field,proposal?.detail||'Testing must select its own exact project and verification inputs');return bad()}
  const testFiles=paths(proposal.testFiles,field+'.testFiles'),buildTargets=paths(proposal.buildTargets,field+'.buildTargets',16)
  let target=''
  if(proposal.testTarget!=='')target=paths([proposal.testTarget],field+'.testTarget',1)[0]??''
  if(required&&(!target||!cs(target)))add('TEST_TARGET',field+'.testTarget','select one exact .csproj for the controlled test runner')
  if(!required&&(target||buildTargets.length))add('TEST_SCOPE',field,'no executable test scope authorized')
  if(target&&!task.testRoots.some(root=>beneath(target,root)))add('TEST_SCOPE',field+'.testTarget','target outside architect-approved test directories')
  for(const p of testFiles){
    if(!task.testRoots.some(root=>beneath(p,root))||control(p)||task.codingFiles.some(c=>key(c)===key(p))||task.sharedFiles.some(c=>key(c)===key(p)))add('TEST_SCOPE',field+'.testFiles','outside exact approved test scope: '+p)
    if(target&&!beneath(p,dir(target)))add('TEST_SCOPE',field+'.testFiles','test file must belong to the selected project directory: '+p)
    if(cs(p)&&key(p)!==key(target))add('TEST_TARGET',field+'.testFiles','only the selected test project may be created or changed: '+p)
  }
  if(required&&proposal.testFramework!=='nunit')add('TEST_FRAMEWORK',field+'.testFramework','NUnit is the only supported authoring framework. Select nunit; do not migrate an existing incompatible project without authorization.')
  const allowedBuilds=new Set([...productionTargets,...task.codingFiles.filter(cs),...task.sharedFiles,...task.codingFiles.filter(sln),...(target?[target]:[])].map(key))
  for(const p of buildTargets)if(!/\.(csproj|sln|slnx)$/i.test(p)||!allowedBuilds.has(key(p)))add('TEST_BUILD_TARGET',field+'.buildTargets','not an authorized build target: '+p)
  if(required&&!productionTargets.length&&!task.codingFiles.some(cs))add('TEST_BUILD_TARGET',field+'.buildTargets','no affected production project is established by the approved architecture')
  if(required&&(!buildTargets.length||[...new Set([...productionTargets,...task.codingFiles.filter(cs)])].some(p=>!buildTargets.some(b=>key(p)===key(b)))))add('TEST_BUILD_TARGET',field+'.buildTargets','include every affected production .csproj as its own build check; a solution is not a substitute for a production scaffold build')
  if(task.tdd&&!testFiles.some(p=>/\.cs$/i.test(p)))add('TEST_SCOPE',field+'.testFiles','TDD requires exact assigned test source files')
  if(diagnostics.length)return bad()
  const requirements=task.requirements??[]
  const behavior=requirements.filter(r=>r.kind==='behavior').map(r=>r.id),structural=requirements.filter(r=>r.kind==='structural').map(r=>r.id)
  const criteria=buildTargets.map((p,i)=>({id:i?'build-'+(i+1):'build',kind:'build',target:p,desc:'Compile '+p}))
  if(target)criteria.push({id:'test',kind:'test',target,desc:'Execute the complete selected test project against all required behavior',...(behavior.length?{covers:behavior}: {})})
  // Structural requirements are semantically verified, never presumed true
  // merely because a file exists or a test process ran.
  const primary=task.codingFiles.find(p=>!control(p))??task.codingFiles[0]
  const reviewCovers=[...structural,...(!target?behavior:[])]
  if(reviewCovers.length||requireRequirements&&!requirements.length)criteria.push({id:'review',kind:'review',target:primary,desc:'Verify required architecture, conventions and observable contract against actual sources',coverage:'structural',...(reviewCovers.length?{covers:reviewCovers}:{})})
  // Existence checks supplement the semantic contract and make non-code
  // delivery tasks verifiable even with the optional semantic audit disabled.
  if(!criteria.length)criteria.push({id:'file',kind:'file',target:primary,desc:'Required file exists'})
  const {architectureOnly,testRoots,requirements:declared,...rest}=task
  return {valid:true,diagnostics,task:{...rest,...(declared.length?{requirements:declared}:{}),testFiles,criteria,...(target?{testFramework:proposal.testFramework}:{}),refactor:task.refactor??false}}
}


// Before Testing registers, Scaffold and non-TDD Coding need only their own
// deterministic production builds. This is NOT an acceptance contract.
export function provisionalProductionTask(architecture,productionTargets){
  const criteria=[...new Set(productionTargets)].map((target,i)=>({id:i?'build-'+(i+1):'build',kind:'build',target,desc:'Compile '+target}))
  const primary=architecture.codingFiles[0]
  if(requiresExecutableTests(architecture)&&!criteria.length)throw Error('No affected production project for '+architecture.id)
  if(!criteria.length)criteria.push({id:'file',kind:'file',target:primary,desc:'Required production file exists'})
  const {architectureOnly,...rest}=architecture
  return freeze({...rest,criteria,testFiles:[]})
}
