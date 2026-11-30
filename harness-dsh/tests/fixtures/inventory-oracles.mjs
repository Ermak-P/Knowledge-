// Reference algorithms from main before the optimization. Keep these simple,
// independent of the production indexes.
import {dirname} from 'node:path'

export function linearRedSelectors(expected,rows){
  const used=new Set(),selected=[]
  for(const e of expected){
    const indexes=[]
    for(let i=0;i<rows.length;i++){
      const r=rows[i]
      if(e.caseCount!==undefined?r.method===e.name:r.name===e.name||r.method===e.name)indexes.push(i)
    }
    if(e.caseCount!==undefined&&indexes.length!==e.caseCount)return {reason:'RED parameterized inventory mismatch: '+e.name+' expected='+e.caseCount+' observed='+indexes.length+' (exact TRX method identity required)'}
    if(e.caseCount===undefined&&indexes.length>1)return {reason:'RED ambiguous test selector: '+e.name+' matched '+indexes.length+' rows; use unique exact display name or method with caseCount'}
    if(indexes.some(i=>used.has(i)))return {reason:'RED overlapping expected test selectors: '+e.name}
    for(const i of indexes)used.add(i)
    selected.push({entry:e,indexes})
  }
  return {selected}
}
export function linearTestPath(path,projects){
  const p=path.toLowerCase()
  return /(?:^|\/)[^/]*tests?(?:\/|\.csproj$)/i.test(p)||projects.some(x=>{const d=dirname(x).replaceAll('\\','/').toLowerCase();return d==='.'?p.endsWith('.cs')||p===x.toLowerCase():p.startsWith(d+'/')})
}
