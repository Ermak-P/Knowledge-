import {dirname} from 'node:path'

const conventionalTestPath=p=>/(?:^|\/)[^/]*tests?(?:\/|\.csproj$)/i.test(p)
const projectDirectory=p=>dirname(p).replaceAll('\\','/').toLowerCase()

export function isTestPath(path: string, projects: string[]) {
  const p=path.toLowerCase()
  return conventionalTestPath(p)||projects.some(x=>{const d=projectDirectory(x);return d==='.'?p.endsWith('.cs')||p===x.toLowerCase():p.startsWith(d+'/')})
}

// Compile only the immutable project list for this inventory pass. Never
// cache Git results, file contents or decisions between freshness checks.
export function createTestPathMatcher(projects: string[]) {
  const directories=new Set(),rootProjects=new Set()
  for(const project of projects){
    const d=projectDirectory(project)
    if(d==='.')rootProjects.add(project.toLowerCase())
    else directories.add(d)
  }
  return (path: string)=>{
    const p=path.toLowerCase()
    if(conventionalTestPath(p))return true
    if(rootProjects.size&&(p.endsWith('.cs')||rootProjects.has(p)))return true
    if(directories.size)for(let i=p.indexOf('/');i!==-1;i=p.indexOf('/',i+1)){
      if(directories.has(p.slice(0,i)))return true
    }
    return false
  }
}
