import {execFileSync,spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync,lstatSync,statSync,readFileSync,realpathSync} from 'node:fs'
import {resolve,relative,dirname,isAbsolute,sep,join} from 'node:path'
import {isTestPath,createTestPathMatcher} from '../testing/test-inventory.ts'
import {PlanScopeError,structuralOnlyTask} from '../../core/planning/planning-boundary.ts'

export function safePath(root: string, value: string, purpose: 'command'|'hash'='command') {
  // Hashing existing Git paths uses filesystem APIs, never a shell. Legal names containing apostrophes, %, & etc must not block the entire TDD seal. Command/write paths retain the stricter policy.
  if(typeof value !== 'string'||!value.trim()||/[\0\r\n]/.test(value)||(purpose!=='hash'&&/[*?<>|"'$&;!%^\x60]/.test(value)))throw Error('unsafe path ('+purpose+'): '+String(JSON.stringify(value)).slice(0,500))
  const target=resolve(root,value), rel=relative(root,target)
  if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))throw Error('path outside workspace')
  const parts=rel.split(sep)
  if(parts.some(p=>p.includes(':')||p.endsWith('.')||p.endsWith(' ')||/^(\.git|\.knowledge|\.harness|\.maintenance|\.dsh|node_modules|bin|obj)$/i.test(p)))throw Error('protected path')
  let cur=root
  for(const part of parts){cur=join(cur,part);try{if(lstatSync(cur).isSymbolicLink())throw Error('symlink/junction path denied')}catch(e){if(e.code!=='ENOENT')throw e}}
  return rel.split(sep).join('/')
}
// One fresh inventory for either the entire workspace or exact requested
// paths. Bound literal pathspecs on Windows; a large selection uses the full
// enumeration with the same exact membership filter.
export function gitFiles(root: string, paths?: readonly string[]): string[] {
  const selected=paths===undefined?undefined:new Set(paths)
  if(selected?.size===0)return []
  const targeted=paths!==undefined&&selected.size<=128&&paths.join(' ').length<=12000
  const args=['ls-files','-z','--cached','--others','--exclude-standard']
  const files=execFileSync('git',targeted?['--literal-pathspecs',...args,'--',...selected]:args,{cwd:root,maxBuffer:64*1024*1024,timeout:30000,windowsHide:true}).toString('utf8').split('\0')
  return [...new Set(files.filter(p=>p&&(!selected||selected.has(p))))]
}
export function gitContainsPath(root: string, path: string) {
  return gitFiles(root,[path]).length!==0
}
export function projectRoot(path: string) {
  const root=realpathSync.native(path)
  const git=realpathSync.native(execFileSync('git',['rev-parse','--show-toplevel'],{cwd:root,timeout:30000}).toString('utf8').trim())
  if(root!==git){
    // Windows may return different spellings of the same directory. Check
    // filesystem identity as well as path equivalence; never accept a child.
    const a=statSync(root,{bigint:true}), b=statSync(git,{bigint:true})
    if(process.platform!=='win32'||relative(root,git)!==''||a.ino===0n||a.dev!==b.dev||a.ino!==b.ino)throw Error('workspace must be repository root')
  }
  return root
}
export function discoverProjects(root: string) {
  return gitFiles(root).filter(p=>/\.csproj$/i.test(p)&&existsSync(resolve(root,p))).sort()
}
export function isControlFile(p: string) {
  return /(?:^|\/)(?:Directory\.Build\..*|Directory\.Packages\.props|global\.json|NuGet\.Config|\.gitignore|\.gitattributes|\.gitmodules|[^/]*\.(?:props|targets|runsettings|sln|slnx))$/i.test(p)
}
// Narrow Git's inventory before transferring thousands of irrelevant paths.
// Preserve tracked/deleted and untracked nonignored paths, then apply the
// original authoritative predicates. Fall back for unsupported pathspecs.
export function testInputFiles(root,projects,{full=false,roots=[]}={}){
  const matchesTestPath=createTestPathMatcher(projects)
  const approvedRoots=roots.map(p=>p.toLowerCase()+'/')
  const filter=paths=>paths.filter(p=>matchesTestPath(p)||isControlFile(p)||approvedRoots.some(dir=>p.toLowerCase().startsWith(dir)))
  const all=()=>filter(gitFiles(root))
  if(full||roots.some(p=>!/^[\w. /-]+$/.test(p)))return all()
  const patterns=['test/**','tests/**','test.csproj','tests.csproj','.props','.targets','.runsettings','.sln','.slnx'].map(s=>':(glob,icase)**/*'+s)
    .concat(['Directory.Build.*','Directory.Packages.props','global.json','NuGet.Config','.gitignore','.gitattributes','.gitmodules'].map(s=>':(glob,icase)**/'+s))
    .concat(roots.map(p=>':(glob,icase)'+p+'/**'))
  for(const project of projects){
    // Avoid assumptions about Unicode case folding or command-line limits.
    if(typeof project!=='string'||/[^\x20-\x7e]|\\/.test(project)||project.split('/').some(s=>!s||s==='.'||s==='..'))return all()
    const dir=dirname(project).replaceAll('\\','/')
    if(dir==='.')return all()
    // Git icase and JavaScript Unicode lowercasing may disagree for arbitrary
    // parent paths. The suffix pathspecs are safe for conventional test dirs.
    if(!isTestPath(dir+'/__inventory_probe__.cs',[]))return all()
  }
  const specs=[...new Set(patterns)]
  if(specs.length>128||specs.join(' ').length>12000)return all()
  try{
    const paths=execFileSync('git',['ls-files','-z','--cached','--others','--exclude-standard','--',...specs],{cwd:root,maxBuffer:64*1024*1024,timeout:30000,windowsHide:true}).toString('utf8').split('\0').filter(Boolean)
    return filter([...new Set(paths)])
  }catch{return all()}
}
export function controlFiles(plan): string[] {
  return [...new Set(plan.flatMap(t=>[...t.codingFiles,...t.testFiles,...(t.sharedFiles??[])]).filter(isControlFile))].sort() as string[]
}
export function plannedTestProjects(plan): string[] {
  return [...new Set(plan.flatMap(t=>t.testFiles).filter(p=>/\.csproj$/i.test(p)))].sort() as string[]
}
// SDK projects normally recursively include *.cs under their own directory.
// Do not infer safe custom Compile exclusions or change the write guard to
// accommodate overlapping new production/test trees.
export function productionProjectsForTask(task,knownProjects=[],testProjects=[]){
  const key=p=>p.replaceAll('\\','/').toLowerCase()
  const dir=p=>key(p).split('/').slice(0,-1).join('/')
  const contains=(a,b)=>a===''||a===b||b.startsWith(a+'/')
  const tests=new Set([...testProjects,...task.criteria.filter(c=>c.kind==='test').map(c=>c.target),...task.testFiles.filter(p=>/\.csproj$/i.test(p))].map(key))
  return [...new Set([...task.codingFiles,...task.criteria.filter(c=>c.kind==='build').map(c=>c.target),
    ...knownProjects.filter(p=>task.codingFiles.some(file=>/\.cs$/i.test(file)&&contains(dir(p),dir(file))))
  ].filter(p=>/\.csproj$/i.test(p)&&!tests.has(key(p))&&!/Tests\.csproj$/i.test(p)))].sort()
}
export function newTestLayoutIssues(plan,isNew,knownProjects=[]){
  const key=p=>p.replaceAll('\\','/').toLowerCase()
  const dir=p=>key(p).split('/').slice(0,-1).join('/')
  const contains=(a,b)=>a===''||a===b||b.startsWith(a+'/')
  const tests=new Set([...plannedTestProjects(plan),...plan.flatMap(t=>t.criteria.filter(c=>c.kind==='test').map(c=>c.target))].map(key))
  const production=[...new Set([
    ...plan.flatMap(t=>[...t.codingFiles,...t.criteria.filter(c=>c.kind==='build').map(c=>c.target)]),
    ...knownProjects.filter(p=>plan.some(t=>t.codingFiles.some(file=>/\.cs$/i.test(file)&&contains(dir(p),dir(file)))))
  ].filter(p=>/\.csproj$/i.test(p)&&!tests.has(key(p))&&!/Tests\.csproj$/i.test(p)))]
  const issues=[]
  for(const task of plan){
    const assigned=task.testFiles.filter(p=>/\.csproj$/i.test(p))
    const targets=[...new Set([...assigned,...(task.tdd?task.criteria.filter(c=>c.kind==='test').map(c=>c.target):[])])]
    for(const test of targets){
      const testDir=dir(test)
      const collisions=production.filter(app=>contains(dir(app),testDir)||contains(testDir,dir(app)))
      // Existing projects can also be unsafe (e.g. after an interrupted run).
      // Do not assume custom Compile exclusions; never permit a workaround
      // by hiding tests behind conditional compilation.
      if(collisions.length)issues.push('task '+task.id+': test project '+test+' overlaps production project directory '+collisions.join(', ')+'; use separate non-nested sibling project directories')
      if(assigned.includes(test)&&isNew(test)&&!task.testFiles.some(p=>/\.cs$/i.test(p)&&contains(testDir,dir(p))))issues.push('task '+task.id+': new test project '+test+' has no planned test source file; list exact .cs test files in testFiles')
    }
  }
  return issues
}
export function testOwnershipIssues(plan){
  const owners=new Map(),issues=[]
  for(const task of plan)for(const path of task.testFiles){
    const k=path.replaceAll('\\','/').toLowerCase(),previous=owners.get(k)
    if(previous&&(previous.tdd||task.tdd))issues.push('test file '+path+' is writable in both '+previous.id+' and '+task.id+'; consolidate shared tests in one task or assign disjoint files; frozen RED inputs cannot be rewritten by another task')
    if(!previous)owners.set(k,task)
  }
  return issues
}
export function validateTaskPaths(root: string, plan, testProjects: string[], approvedControls: string[] = [], knownProjects: string[] = [], {architectureOnly=false,priorProductionProjects=[]}={}) {
  const diagnostics=[],add=(code,path,detail)=>diagnostics.push({code,path,reason:detail})
  const reject=()=>{
    if(!diagnostics.length)return
    const first=diagnostics[0],error=new PlanScopeError(diagnostics.map(row=>row.reason).join('; '),first.code,first.path)
    error.diagnostics=diagnostics
    throw error
  }
  const authorized=new Set(approvedControls),discovered=new Set(testProjects)
  const availableBuilds=new Set<string>(priorProductionProjects),availableTests=new Set<string>(),availableFiles=new Set<string>()
  const planned=plannedTestProjects(plan),allTests=[...new Set([...testProjects,...planned])]
  const paths=[...new Set(plan.flatMap(task=>[...task.codingFiles,...task.testFiles,...(task.sharedFiles??[]),...(task.testRoots??[]),...task.criteria.map(c=>c.target)]))]
  for(const path of paths)try{if(safePath(root,path)!==path)throw Error('plan paths must be canonical repo-relative: '+path)}catch(error){add('PLAN_PATH','tasks.files',String(error))}
  reject() // No Git or filesystem evaluation with unsafe paths.
  const ignored=spawnSync('git',['check-ignore','--stdin','-z'],{cwd:root,input:paths.join('\0')+'\0',timeout:30000,encoding:'utf8',windowsHide:true})
  if(ignored.error||![0,1].includes(ignored.status))throw Error('cannot determine Git input scope')
  if(ignored.status===0)for(const path of ignored.stdout.split('\0').filter(Boolean))add('PLAN_IGNORED_PATH','tasks.files','plan path is Git-ignored: '+path)
  // One bounded literal Git query for the missing project candidates in this
  // validation. Never reuse membership across validations or acceptance gates.
  const missingProjects=paths.filter(p=>/\.(csproj|sln|slnx)$/i.test(p)&&!existsSync(resolve(root,p)))
  const missingSet=new Set(missingProjects)
  const indexed=new Set(gitFiles(root,missingProjects))
  const isIndexed=p=>missingSet.has(p)?indexed.has(p):gitContainsPath(root,p)
  for(const detail of newTestLayoutIssues(plan,p=>!existsSync(resolve(root,p))&&!isIndexed(p),knownProjects))add('PLAN_TEST_PROJECT_LAYOUT','tasks.*.testFiles','invalid new test project layout: '+detail)
  for(const detail of testOwnershipIssues(plan))add('PLAN_TEST_FILE_OWNERSHIP','tasks.*.testFiles','PLAN_TEST_FILE_OWNERSHIP at tasks.testFiles: '+detail)
  const key=p=>process.platform==='win32'?p.toLowerCase():p
  for(const task of plan){
    const field='tasks.'+task.id,owned=[...task.codingFiles,...task.testFiles,...(task.sharedFiles??[])]
    if(new Set(owned.map(key)).size!==owned.length)add('PLAN_FILE_SCOPE',field,'overlapping file scopes')
    for(const p of owned){
      if(isControlFile(p)&&!authorized.has(p))add('PLAN_CONTROL_APPROVAL',field,'build/test control file requires separate approval: '+p)
      if(task.codingFiles.includes(p)&&isTestPath(p,allTests))add('PLAN_ROLE_SCOPE',field+'.codingFiles','Coding scope contains tests: '+p+' (task '+task.id+')')
      if(task.testFiles.includes(p)&&!isTestPath(p,allTests))add('PLAN_ROLE_SCOPE',field+'.testFiles','Testing scope contains production file: '+p+' (task '+task.id+')')
      if(task.testFiles.includes(p)&&/\.csproj$/i.test(p)&&existsSync(resolve(root,p))&&!discovered.has(p))add('PLAN_TEST_PROJECT_IDENTITY',field+'.testFiles','existing project is not established as a test project: '+p+'; use evaluated project facts before granting test write scope')
      if(!existsSync(resolve(root,p))&&/\.(csproj|sln|slnx)$/i.test(p)&&isIndexed(p))add('PLAN_TRACKED_PROJECT_MISSING',field,'tracked project is missing: '+p)
    }
    for(const p of task.sharedFiles??[]){if(!/\.sln$/i.test(p)||!existsSync(resolve(root,p))||!lstatSync(resolve(root,p)).isFile())add('PLAN_SHARED_SCOPE',field+'.sharedFiles','shared registration requires an existing solution file: '+p);else availableBuilds.add(p)}
    for(const rootPath of task.testRoots??[]){
      const matching=knownProjects.filter(p=>p.toLowerCase().startsWith(rootPath.toLowerCase()+'/'))
      if(matching.some(p=>!allTests.some(x=>x.toLowerCase()===p.toLowerCase())&&task.codingFiles.some(x=>x.toLowerCase().startsWith(rootPath.toLowerCase()+'/'))))add('PLAN_TEST_ROOT',field+'.testRoots','test root overlaps production project: '+rootPath)
      if(existsSync(resolve(root,rootPath))&&!lstatSync(resolve(root,rootPath)).isDirectory())add('PLAN_TEST_ROOT',field+'.testRoots','test root must be a directory: '+rootPath)
    }
    for(const p of task.codingFiles)if(/\.(csproj|sln|slnx)$/i.test(p))availableBuilds.add(p)
    for(const p of task.testFiles)if(/\.csproj$/i.test(p)){availableTests.add(p);availableBuilds.add(p)}
    for(const p of owned)availableFiles.add(p)
    for(const c of task.criteria){
      const at=field+'.criteria.'+c.id
      if((c.kind==='review'||c.kind==='file')&&!availableFiles.has(c.target)&&!existsSync(resolve(root,c.target)))add('PLAN_TARGET',at,'criterion target does not exist or belong to the current or earlier task: '+c.target+' (task '+task.id+', criterion '+c.id+')')
      // Read-only review of an existing protected file does not grant write
      // permission. Changes still require scope and explicit user approval.
      if(c.kind==='build'&&(!/\.(csproj|sln|slnx)$/i.test(c.target)||(!existsSync(resolve(root,c.target))&&!availableBuilds.has(c.target))))add('PLAN_BUILD_TARGET',at,'build target must exist or be created in the current or earlier task: '+c.target+' (task '+task.id+', criterion '+c.id+')')
      if(c.kind==='test'&&!discovered.has(c.target)&&!availableTests.has(c.target))add('PLAN_TEST_TARGET',at,'test target is not a discovered or planned test project: '+c.target+' (task '+task.id+', criterion '+c.id+')')
    }
    if(!architectureOnly&&owned.some(p=>/\.(cs|csproj)$/i.test(p))){
      if(!task.criteria.some(c=>c.kind==='build'))add('PLAN_BUILD_REQUIRED',field,'C# changes require a build criterion (task '+task.id+')')
      if(!task.criteria.some(c=>c.kind==='test')&&!(task.tdd===false&&structuralOnlyTask(task)&&task.requirements.every(r=>task.criteria.some(c=>c.kind==='review'&&c.covers?.includes(r.id)))))add('PLAN_TEST_REQUIRED',field,'C# changes require an actual discovered or planned test project; no-test success is not supported (task '+task.id+')')
    }
  }
  reject()
}
export function hashFiles(root: string, paths: string[], snapshot?: Map<string,string>, budget?: {check:()=>void,maxBytes:number}) {
  const hash=createHash('sha256')
  let remaining=budget?.maxBytes??Infinity
  for(const p of [...new Set(paths)].sort()){
    budget?.check()
    try{safePath(root,p,'hash')}catch(error){throw Error('cannot hash workspace input '+String(JSON.stringify(p)).slice(0,500)+': '+String(error))}hash.update(JSON.stringify(p))
    const path=resolve(root,p)
    if(existsSync(path)){
      const st=lstatSync(path);if(!st.isFile())throw Error('not a file: '+p)
      if(st.size>remaining)throw Error('workspace input byte budget exceeded: '+p)
      const data=readFileSync(path);remaining-=data.length
      if(remaining<0)throw Error('workspace input byte budget exceeded: '+p)
      budget?.check()
      const bytes=createHash('sha256').update(data).digest();hash.update(bytes);snapshot?.set(p,bytes.toString('hex'))
    }
    else {hash.update('missing');snapshot?.set(p,'missing')}
  }
  return hash.digest('hex')
}
