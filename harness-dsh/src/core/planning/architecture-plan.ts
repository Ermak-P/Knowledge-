import type {ArchitectureTask,Criterion,ExecutionValidation,PlanValidation,Requirement} from '../../contracts/execution-contract.ts'
import {normalizePlanPath,PlanScopeError,planningDiagnostic,structuralOnlyTask} from './planning-boundary.ts'
import {freeze} from './plan-validator.ts'

const str={type:'string'},strings={type:'array',items:str}
const object=(properties,required)=>({type:'object',properties,required,additionalProperties:false})
const list=values=>({type:'string',enum:values})
export const planConfirmationSchema=object({planId:str},['planId'])
export const architecturePlanSchema=object({
  questions:strings,
  tasks:{type:'array',items:object({
    objective:{...str,description:'One independently verifiable production responsibility, ordered by dependency. Harness runs a separate TDD cycle for each applicable task.'},
    codingFiles:{...strings,description:'Exact repository-relative production source/project and exclusive control files, using forward slashes. No test source or test project files; shared solution files belong in sharedFiles.'},
    testRoots:{...strings,description:'Exact repository-relative test directories, existing or proposed, using forward slashes. Required for C# behavior or an existing required test suite; empty for purely structural setup verified by build and independent review when no test authoring is needed. Keep directories separate and non-nested. Testing chooses test project/files, not commands.'},
    sharedFiles:{...strings,description:'Existing .sln files for additive registration of assigned projects. After the first RED only Harness can register projects. Other control changes have one explicit owner in the plan.'},
    context:{type:'string',description:'Essential production architecture, public API/interaction contracts and observed project conventions. Keep concise. No algorithms or test design.'},
    requirements:{type:'array',items:object({
      quote:{type:'string',description:'Exact excerpt of the original user request.'},
      expected:{type:'string',description:'Required observable behavior or structural result. Preserve explicit user-supplied examples and values; no invented test cases, test data or calculated expected test values. Testing selects and verifies test oracles.'},
      kind:list(['behavior','structural'])
    },['quote','expected','kind'])}
  },['objective','codingFiles','testRoots','sharedFiles','requirements'])}
},['tasks'])
export const testingScopeSchema=object({
  verdict:list(['pass','blocked']),detail:str,
  testFiles:{...strings,description:'Exact authored test files to create or change, within architect-approved testRoots. A new testTarget is included automatically. Reuse an existing compatible project without editing frozen inputs; for a previously frozen project select only new test source files.'},
  testTarget:{type:'string',description:'Exact .csproj selected for dotnet test. Empty only for work without executable tests.'},
  buildTargets:{...strings,description:'Optional legacy field: Harness derives mandatory affected production builds when omitted. If explicitly supplied, include every affected production project; an additional authorized solution or test project build is allowed.'},
  testFramework:{...list(['nunit']),description:'Legacy optional field; host defaults to NUnit and verifies existing project compatibility.'}
},['verdict','detail','testFiles','testTarget'])
const isObject=x=>!!x&&typeof x==='object'&&!Array.isArray(x)
const exact=(x,keys)=>isObject(x)&&Object.keys(x).every(k=>keys.includes(k))
const text=(x,n=4000)=>typeof x==='string'&&!!x.trim()&&x.length<=n
const key=p=>p.replaceAll('\\','/').toLowerCase()
const beneath=(p,dir)=>key(p).startsWith(key(dir)+'/')
const dir=p=>p.split('/').slice(0,-1).join('/')
const cs=p=>/\.csproj$/i.test(p)
const sln=p=>/\.sln$/i.test(p)
const control=p=>/(?:^|\/)(?:Directory\.Build\..*|Directory\.Packages\.props|global\.json|NuGet\.Config|\.gitignore|\.gitattributes|\.gitmodules|[^/]*\.(?:props|targets|runsettings|sln|slnx))$/i.test(p)
export const requiresExecutableTests=t=>t.tdd||!structuralOnlyTask(t)&&t.codingFiles.some(p=>/\.(cs|csproj)$/i.test(p))
export const needsTestingScope=t=>requiresExecutableTests(t)||t.testRoots.length>0
// Host policy derives TDD from the independently audited requirements and
// approved test scope; Planning cannot set the TDD flag directly.
export function selectTdd(codingFiles,{request='',tddMode='auto',requirements,testRoots}={}){
  if(!['auto','off'].includes(tddMode))throw Error('invalid tddMode')
  if(tddMode==='off'||/^\s*TDD:[ \t]*OFF[ \t]*(?:\r?\n|$)/i.test(request))return false
  return !structuralOnlyTask({requirements,testRoots})&&codingFiles.some(p=>/\.cs$/i.test(p))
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
export function validateArchitecture(raw,{request,requireRequirements=true,internal=false,scope,tddMode='auto'}={}):PlanValidation<ArchitectureTask>{
  const {diagnostics,add,paths}=collector()
  const bad=()=>({valid:false,diagnostics})
  if(!exact(raw,['tasks','questions'])||!Array.isArray(raw.tasks)||raw.tasks.length>32){add('PLAN_ARCH_SHAPE','tasks','return architecture tasks, not checks, IDs, or testing commands');return bad()}
  if(raw.questions!==undefined&&(!Array.isArray(raw.questions)||raw.questions.length>10||raw.questions.some(q=>!text(q,2000)))){add('PLAN_QUESTIONS','questions','invalid clarification');return bad()}
  if(raw.questions?.length){if(raw.tasks.length){add('PLAN_MIXED_OUTPUT','tasks','questions or tasks, not both');return bad()}return {valid:true,diagnostics,clarification:true}}
  if(!raw.tasks.length){add('PLAN_TASKS','tasks','provide at least one delivery task');return bad()}
  const tasks:ArchitectureTask[]=[]
  let earlierExecutable=false
  for(const [i,t] of raw.tasks.entries()){
    const field='tasks['+i+']'
    const keys=['objective','codingFiles','testRoots','sharedFiles','context','requirements']
    if(!exact(t,internal?[...keys,'id','architectureOnly','criteria','testFiles','tdd']:keys)){add('PLAN_ARCH_TASK',field,'use architecture and requirements only; Testing selects test files, framework and commands');continue}
    if(internal&&(t.architectureOnly!==true||t.id!=='task-'+(i+1)||!Array.isArray(t.criteria)||t.criteria.length||!Array.isArray(t.testFiles)||t.testFiles.length)){add('PLAN_ARCH_TASK',field,'invalid saved architectural contract');continue}
    if(!text(t.objective,8000))add('PLAN_OBJECTIVE',field+'.objective','missing objective')
    if(t.context!==undefined&&!text(t.context,8000))add('PLAN_CONTEXT',field+'.context','invalid or excessively large architecture context (maximum 8000 characters)')
    const codingFiles=paths(t.codingFiles,field+'.codingFiles'),testRoots=paths(t.testRoots,field+'.testRoots',16),sharedFiles=paths(t.sharedFiles,field+'.sharedFiles',8)
    if(!codingFiles.length)add('PLAN_ARCH_PRODUCTION',field+'.codingFiles','no production or owned configuration file specified')
    if(sharedFiles.some(p=>!sln(p)))add('PLAN_SHARED_KIND',field+'.sharedFiles','shared registration supports existing .sln files only; assign other configuration files to one owner')
    if(sharedFiles.some(p=>codingFiles.some(c=>key(c)===key(p))))add('PLAN_SHARED_SCOPE',field+'.sharedFiles','list a shared solution only here, not in codingFiles')
    if(testRoots.some(root=>codingFiles.some(p=>beneath(p,root)||key(p)===key(root))))add('PLAN_TEST_ROOT',field+'.testRoots','test directory overlaps authored production files')
    if(testRoots.some(root=>codingFiles.filter(cs).some(p=>!dir(p)||key(root)===key(dir(p))||beneath(root,dir(p))||beneath(dir(p),root))))add('PLAN_TEST_ROOT',field+'.testRoots','test project directories must not contain or be contained in production project directories')
    if(codingFiles.some(control)&&earlierExecutable)add('PLAN_SHARED_AFTER_FREEZE',field+'.codingFiles','exclusive control edits must finish before the first frozen RED; later tasks can request Host-managed additive solution registration through sharedFiles')
    const requirements:Requirement[]=[],byQuote=new Map<string,Requirement>()
    if(!Array.isArray(t.requirements)||t.requirements.length>128||requireRequirements&&!t.requirements.length)add('PLAN_REQUIREMENTS',field+'.requirements','declare material user requirements once, without test mappings')
    else for(const [j,row] of t.requirements.entries()){
      const at=field+'.requirements['+j+']',expected=internal?row?.description:row?.expected
      if(!exact(row,internal?['id','quote','description','kind']:['quote','expected','kind'])||!text(row.quote)||!text(expected)||!['behavior','structural'].includes(row.kind)){add('PLAN_REQUIREMENT',at,'each requirement needs a verbatim quote, observable required behavior or structural result, and kind');continue}
      if(typeof request==='string'&&!request.includes(row.quote)){add('PLAN_REQUIREMENT_QUOTE',at+'.quote','not an exact excerpt of the request');continue}
      const old=byQuote.get(row.quote)
      if(old){
        if(old.kind!==row.kind){add('PLAN_REQUIREMENT_KIND',at,'same quote has conflicting behavioral/structural classifications');continue}
        if(old.description!==expected){const merged=old.description+'\n'+expected;if(merged.length>4000)add('PLAN_REQUIREMENT_DESCRIPTION',at,'combined expectation too long');else old.description=merged}
        continue
      }
      const req:Requirement={id:'R'+(requirements.length+1),quote:row.quote,description:expected,kind:row.kind}
      byQuote.set(row.quote,req);requirements.push(req)
    }
    const tdd=selectTdd(codingFiles,{request,tddMode,requirements,testRoots})
    if(internal&&t.tdd!==tdd)add('PLAN_TDD_POLICY',field+'.tdd','saved plan no longer matches host TDD policy; start a new run')
    const task:ArchitectureTask={id:'task-'+(i+1),architectureOnly:true,objective:t.objective,codingFiles,testRoots,sharedFiles,tdd,requirements,testFiles:[],criteria:[],...(t.context?{context:t.context}: {})}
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
export function materializeExecutionTask(task:ArchitectureTask,proposal,{productionTargets=[],requireRequirements=true,isNewTestTarget=()=>false}={}):ExecutionValidation{
  const {diagnostics,add,paths}=collector(),field='tasks.'+task.id
  const bad=()=>({valid:false,diagnostics})
  const required=requiresExecutableTests(task),structureOnly=structuralOnlyTask(task)
  const mandatoryBuilds=[...new Set([...productionTargets,...task.codingFiles.filter(cs)])]
  const hostBuilds=structureOnly||required?mandatoryBuilds:[]
  if(!required&&proposal===null)proposal={verdict:'pass',detail:'No executable test scope',testFiles:[],testTarget:'',buildTargets:hostBuilds}
  if(!exact(proposal,['verdict','detail','testFiles','testTarget','buildTargets','testFramework'])||proposal.verdict!=='pass'||!text(proposal.detail)){add('TEST_PREPARATION',field,proposal?.detail||'Testing must select its own exact project and verification inputs');return bad()}
  const testFiles=paths(proposal.testFiles,field+'.testFiles'),buildTargets=paths(proposal.buildTargets===undefined?hostBuilds:proposal.buildTargets,field+'.buildTargets',16)
  let target=''
  if(proposal.testTarget!=='')target=paths([proposal.testTarget],field+'.testTarget',1)[0]??''
  if(required&&(!target||!cs(target)))add('TEST_TARGET',field+'.testTarget','select one exact .csproj for the controlled test runner')
  if(!required&&(target||!structureOnly&&buildTargets.length||structureOnly&&testFiles.length))add('TEST_SCOPE',field,'no executable test scope authorized')
  if(target&&!task.testRoots.some(root=>beneath(target,root)))add('TEST_SCOPE',field+'.testTarget','target outside architect-approved test directories')
  // Only a host-confirmed NEW project may be added implicitly. Existing
  // projects are not granted edit rights just because they are selected to run.
  if(required&&target&&cs(target)&&!diagnostics.length&&!testFiles.some(p=>key(p)===key(target))&&isNewTestTarget(target))testFiles.push(target)
  for(const p of testFiles){
    if(!task.testRoots.some(root=>beneath(p,root))||control(p)||task.codingFiles.some(c=>key(c)===key(p))||task.sharedFiles.some(c=>key(c)===key(p)))add('TEST_SCOPE',field+'.testFiles','outside exact approved test scope: '+p)
    if(target&&!beneath(p,dir(target)))add('TEST_SCOPE',field+'.testFiles','test file must belong to the selected project directory: '+p)
    if(cs(p)&&key(p)!==key(target))add('TEST_TARGET',field+'.testFiles','only the selected test project may be created or changed: '+p)
  }
  if(required&&proposal.testFramework!==undefined&&proposal.testFramework!=='nunit')add('TEST_FRAMEWORK',field+'.testFramework','NUnit is the only supported authoring framework. Select nunit; do not migrate an existing incompatible project without authorization.')
  const allowedBuilds=new Set([...productionTargets,...task.codingFiles.filter(cs),...task.sharedFiles,...task.codingFiles.filter(sln),...(target?[target]:[])].map(key))
  for(const p of buildTargets)if(!/\.(csproj|sln|slnx)$/i.test(p)||!allowedBuilds.has(key(p)))add('TEST_BUILD_TARGET',field+'.buildTargets','not an authorized build target: '+p)
  if((required||structureOnly&&task.codingFiles.some(p=>/\.(cs|csproj)$/i.test(p)))&&!mandatoryBuilds.length)add('TEST_BUILD_TARGET',field+'.buildTargets','no affected production project is established by the approved architecture')
  if((required||structureOnly&&hostBuilds.length)&&(!buildTargets.length||hostBuilds.some(p=>!buildTargets.some(b=>key(p)===key(b)))))add('TEST_BUILD_TARGET',field+'.buildTargets','include every affected production .csproj as its own build check; a solution is not a substitute for a production scaffold build')
  if(task.tdd&&!testFiles.some(p=>/\.cs$/i.test(p)))add('TEST_SCOPE',field+'.testFiles','TDD requires exact assigned test source files')
  if(diagnostics.length)return bad()
  const requirements=task.requirements??[]
  const behavior=requirements.filter(r=>r.kind==='behavior').map(r=>r.id),structural=requirements.filter(r=>r.kind==='structural').map(r=>r.id)
  const criteria:Criterion[]=buildTargets.map((p,i)=>({id:i?'build-'+(i+1):'build',kind:'build',target:p,desc:'Compile '+p}))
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
  return {valid:true,diagnostics,task:{...rest,...(declared.length?{requirements:declared}:{}),testFiles,criteria,...(target?{testFramework:'nunit'}:{})}}
}


// Before Testing registers, Scaffold and non-TDD Coding need only their own
// deterministic production builds. This is NOT an acceptance contract.
export function provisionalProductionTask(architecture,productionTargets){
  const criteria:Criterion[]=[...new Set<string>(productionTargets)].map((target,i)=>({id:i?'build-'+(i+1):'build',kind:'build',target,desc:'Compile '+target}))
  const primary=architecture.codingFiles[0]
  if(requiresExecutableTests(architecture)&&!criteria.length)throw Error('No affected production project for '+architecture.id)
  if(!criteria.length)criteria.push({id:'file',kind:'file',target:primary,desc:'Required production file exists'})
  const {architectureOnly,...rest}=architecture
  return freeze({...rest,criteria,testFiles:[]})
}
