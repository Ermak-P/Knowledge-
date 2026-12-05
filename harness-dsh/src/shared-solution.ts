// A shared solution is a narrowly authorized project-registration resource,
// not a grant to rewrite build controls or pre-existing project entries.
const guid='\\{[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\\}'
const projectPattern=new RegExp('^Project\\("('+guid+')"\\)\\s*=\\s*"([^"]+)",\\s*"([^"]+)",\\s*"('+guid+')"\\s*$')
const folderTypes=new Set(['{2150e333-8fdc-42a3-9474-1a3956d46de8}','{66a26720-8fb5-11d2-aa7e-00c04f688dde}'])
const csharpTypes=new Set(['{fae04ec0-301f-11d3-bf4b-00c04f79efbc}','{9a19103f-16f7-4668-be54-9a1e7a4f7556}'])
const key=x=>x.toLowerCase()
function relativeProject(solution,relative){
  if(typeof relative!=='string'||!relative||/^[\\/]|[:\0\r\n]/.test(relative))return null
  const parts=solution.split('/').slice(0,-1)
  for(const p of relative.replaceAll('\\','/').split('/')){
    if(!p||p==='.')continue
    if(p==='..'){if(!parts.length)return null;parts.pop()}else parts.push(p)
  }
  return parts.join('/')
}
function parseSolution(solution,text){
  if(typeof text!=='string'||text.length>2*1024*1024||text.includes('\0'))throw Error('unsupported solution encoding or size')
  const lines=text.replace(/^\uFEFF/,'').split(/\r\n|\r|\n/).filter(line=>line.trim()).map(line=>line.trimEnd())
  if(!lines[0]?.startsWith('Microsoft Visual Studio Solution File, Format Version '))throw Error('not a classic Visual Studio solution')
  const projects=new Map(),sections=new Map(),configurations=new Set()
  let current=null,section=null,global=false,ended=false
  for(const [i,line] of lines.entries()){
    const trimmed=line.trim(),match=projectPattern.exec(trimmed)
    if(match){
      if(current||global||ended)throw Error('invalid solution project layout')
      const id=key(match[4])
      if(projects.has(id))throw Error('duplicate solution project GUID')
      current={id,type:key(match[1]),name:match[2],path:relativeProject(solution,match[3]),start:i,end:-1}
      projects.set(id,current);continue
    }
    if(trimmed==='EndProject'){
      if(!current)throw Error('unmatched EndProject')
      current.end=i;current=null;continue
    }
    if(current)continue
    if(trimmed==='Global'){if(global||ended)throw Error('duplicate Global');global=true;continue}
    if(trimmed==='EndGlobal'){if(!global||section)throw Error('unmatched EndGlobal');global=false;ended=true;continue}
    const sec=/^GlobalSection\(([^)]+)\)\s*=\s*(preSolution|postSolution)$/.exec(trimmed)
    if(sec){
      if(!global||section||sections.has(sec[1]))throw Error('invalid global section layout')
      section={name:sec[1],when:sec[2],start:i,end:-1,body:[]};sections.set(section.name,section);continue
    }
    if(trimmed==='EndGlobalSection'){
      if(!section)throw Error('unmatched EndGlobalSection')
      section.end=i;section=null;continue
    }
    if(section){
      section.body.push({i,line:trimmed})
      if(section.name==='SolutionConfigurationPlatforms'){
        const eq=trimmed.indexOf(' = ')
        if(eq>0)configurations.add(trimmed.slice(0,eq))
      }
    }
  }
  if(current||section||global||!ended)throw Error('incomplete solution structure')
  return {lines,projects,sections,configurations}
}
export function solutionProjectPaths(solution,text){
  return [...parseSolution(solution,text).projects.values()].filter(p=>p.path&&/\.csproj$/i.test(p.path)&&csharpTypes.has(p.type)).map(p=>p.path)
}
export function solutionRegistrationIssue(solution,before,after,allowedProjects){
  try{
    const old=parseSolution(solution,before),next=parseSolution(solution,after)
    const permitted=new Set(allowedProjects.map(key))
    const oldPaths=new Set([...old.projects.values()].filter(p=>p.path).map(p=>key(p.path)))
    const added=new Map(),removed=new Set()
    for(const p of next.projects.values()){
      if(old.projects.has(p.id))continue
      if(!csharpTypes.has(p.type)||!p.path||!permitted.has(key(p.path))||oldPaths.has(key(p.path))||p.end!==p.start+1||key(before).includes(p.id))throw Error('unapproved, duplicate or non-additive project registration: '+String(p.path))
      if(p.name.toLowerCase()!==p.path.split('/').at(-1).replace(/\.csproj$/i,'').toLowerCase())throw Error('registered project name must match selected project')
      added.set(p.id,p);oldPaths.add(key(p.path));removed.add(p.start);removed.add(p.end)
    }
    const configPattern=new RegExp('^('+guid+')\\.(.+)\\.(ActiveCfg|Build\\.0)\\s*=\\s*(.+)$')
    const nestedPattern=new RegExp('^('+guid+')\\s*=\\s*('+guid+')$')
    const seen=new Set()
    // Only entries for an added project or an already registered project
    // belonging to this role may be inserted. Existing entries stay intact.
    // This permits one exact edit per section rather than forcing a huge
    // solution rewrite in a single tool call.
    const own=new Map([...added,...[...old.projects].filter(([id,p])=>csharpTypes.has(p.type)&&p.path&&permitted.has(key(p.path)))])
    for(const [name,section] of next.sections){
      if(!['ProjectConfigurationPlatforms','NestedProjects'].includes(name))continue
      const oldSection=old.sections.get(name)
      if(!oldSection&&section.when!==(name==='NestedProjects'?'preSolution':'postSolution'))throw Error('unsupported added solution section')
      const oldRows=new Set(oldSection?.body.map(row=>row.line)??[])
      const oldKeys=new Set()
      for(const row of oldSection?.body??[]){
        const m=(name==='NestedProjects'?nestedPattern:configPattern).exec(row.line)
        if(m)oldKeys.add(name==='NestedProjects'?name+key(m[1]):name+key(m[1])+m[2]+'.'+m[3])
      }
      let newRows=0
      for(const row of section.body){
        if(oldRows.has(row.line))continue
        const m=(name==='NestedProjects'?nestedPattern:configPattern).exec(row.line)
        if(!m||!own.has(key(m[1])))continue
        const id=key(m[1]),unique=name==='NestedProjects'?name+id:name+id+m[2]+'.'+m[3]
        if(seen.has(unique)||oldKeys.has(unique))throw Error('duplicate or changed existing project configuration or folder mapping')
        seen.add(unique)
        if(name==='NestedProjects'){
          const parent=old.projects.get(key(m[2]))
          if(!parent||!folderTypes.has(parent.type))throw Error('project folder must be an existing solution folder')
        }else if(!old.configurations.has(m[2])||!m[4].trim()||/[{}\r\n]/.test(m[4]))throw Error('project configuration is not based on an existing solution configuration')
        removed.add(row.i);newRows++
      }
      if(!oldSection){
        if(!newRows||newRows!==section.body.length)throw Error('new solution section contains unrelated entries')
        removed.add(section.start);removed.add(section.end)
      }
    }
    if(!removed.size)throw Error('shared edit must add an assigned project or its missing registration entries')
    const preserved=next.lines.filter((_,i)=>!removed.has(i))
    if(JSON.stringify(preserved)!==JSON.stringify(old.lines))throw Error('shared solution must preserve every existing project, configuration, section and nonempty line')
    return null
  }catch(e){return String(e.message??e)}
}
export function registrationProjects(task,role){
  const tests=task.criteria.filter(c=>c.kind==='test').map(c=>c.target)
  return role==='testing'?tests:[...new Set(task.criteria.filter(c=>c.kind==='build'&&/\.csproj$/i.test(c.target)&&!tests.includes(c.target)).map(c=>c.target))]
}
export function missingSolutionProjects(task,role,read){
  const targets=registrationProjects(task,role),missing=[]
  for(const path of task.sharedFiles??[]){
    const solution=parseSolution(path,read(path))
    for(const project of targets){
      const actual=[...solution.projects.values()].find(p=>p.path&&key(p.path)===key(project)&&csharpTypes.has(p.type))
      if(!actual){missing.push({solution:path,project,reason:'project entry missing'});continue}
      const rows=solution.sections.get('ProjectConfigurationPlatforms')?.body??[]
      if([...solution.configurations].some(config=>!rows.some(r=>r.line.toLowerCase().startsWith((actual.id+'.'+config+'.ActiveCfg = ').toLowerCase())))||solution.configurations.size&&!rows.some(r=>r.line.toLowerCase().startsWith(actual.id+'.')&&/\.Build\.0\s*=/.test(r.line)))missing.push({solution:path,project,reason:'project configuration missing'})
    }
  }
  return missing
}
