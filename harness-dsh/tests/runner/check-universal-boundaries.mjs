// Static import boundary check. Not a runtime or security qualification.
import {readFileSync,readdirSync,existsSync,statSync} from 'node:fs'
import {dirname,join,resolve,relative,sep} from 'node:path'
import {fileURLToPath} from 'node:url'
const src=resolve(fileURLToPath(new URL('../../src/',import.meta.url)))
const walk=dir=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(join(dir,e.name)):[join(dir,e.name)])
const codeFile=p=>/\.(ts|tsx|mjs|cjs|js)$/.test(p)
const seeds=['core','contracts','dotnet'].flatMap(dir=>walk(join(src,dir))).filter(codeFile)
const visited=new Set(),errors=[]
const rel=p=>relative(src,p).split(sep).join('/')
function visit(path){
  if(visited.has(path))return
  visited.add(path)
  const local=rel(path)
  if(local.startsWith('adapters/')){errors.push('Shared source reaches host adapter: '+local);return}
  const source=readFileSync(path,'utf8')
  // Current sources use explicit static relative imports and literal dynamic imports.
  // This intentionally does not attempt to parse computed module specifiers.
  const imports=[...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)].map(m=>m[1])
  for(const spec of imports){
    if(spec.startsWith('@deepseek-ai/')||spec.startsWith('@opencode/'))errors.push(local+' imports host SDK '+spec)
    if(!spec.startsWith('.'))continue
    const target=resolve(dirname(path),spec)
    if(!target.startsWith(src+sep)){if(codeFile(target))errors.push(local+' imports outside production source: '+spec);continue}
    if(!existsSync(target)||!statSync(target).isFile()){errors.push(local+' missing import '+spec);continue}
    if(codeFile(target))visit(target)
  }
}
for(const path of seeds)visit(path)
console.log(JSON.stringify({seeds:seeds.length,visited:visited.size,errors},null,2))
if(errors.length)process.exitCode=1

// Report module reachability from actual package and GUI entry points, not from
// every shared file. Literal require/import and worker URL edges are included.
// This is a candidate inventory, not proof that an exported symbol is unused.
const productionRoots=['index.ts','engineering.ts','handoffs.ts','adapters/dsh/ui/index.mjs','adapters/dsh/ui/client-entry.js',...existsSync(join(src,'adapters/dsh/ui/client.js'))?['adapters/dsh/ui/client.js']:[],'core/index.ts','dotnet/index.ts','adapters/opencode/plugin.mjs','adapters/opencode/tui.tsx','adapters/opencode/gui-entry.cjs'].map(p=>join(src,p))
const reachable=new Set(),unresolved=[],outside=[]
function trace(path){
  if(reachable.has(path))return
  reachable.add(path)
  if(!existsSync(path)||!statSync(path).isFile()){unresolved.push(rel(path));return}
  const source=readFileSync(path,'utf8')
  const edges=[...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\brequire\s*\(\s*|\bnew\s+URL\s*\(\s*)['"]([^'"]+)['"]/g)].map(m=>m[1])
  for(const spec of edges){
    if(!spec.startsWith('.'))continue
    const target=resolve(dirname(path),spec)
    if(!codeFile(target))continue
    if(!target.startsWith(src+sep)){outside.push(rel(path)+' -> '+spec);continue}
    trace(target)
  }
}
productionRoots.forEach(trace)
const unreachable=walk(src).filter(codeFile).filter(p=>!reachable.has(p)).map(rel).sort()
console.log(JSON.stringify({productionReachability:{roots:productionRoots.map(rel),reachable:reachable.size,unreachableCandidates:unreachable,unresolvedLiteralImports:unresolved.sort(),outsideProductionImports:outside.sort(),limitations:'Literal module edges only; no symbol-level or dynamic execution proof'}},null,2))

if(unreachable.length||unresolved.length||outside.length)process.exitCode=1

// Test-only export candidates: module reachability alone does not prove every export is live.
// This is an advisory lexical inventory, not an authority to delete code.
const packageRoot=dirname(src)
const sourceFiles=walk(src).filter(codeFile)
const qualificationRoots=['tests','tools','type-tests'].map(dir=>join(packageRoot,dir)).filter(existsSync)
const verificationFiles=qualificationRoots.flatMap(walk).filter(codeFile).filter(p=>p!==fileURLToPath(import.meta.url))
const sources=new Map([...sourceFiles,...verificationFiles].map(p=>[p,readFileSync(p,'utf8')]))
const candidateSymbols=[]
const uses=(source,name)=>new RegExp('\\b'+name+'\\b').test(source)
for(const path of sourceFiles){
  const source=sources.get(path)
  for(const match of source.matchAll(/^export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)){
    const name=match[1]
    if((source.match(new RegExp('\\b'+name+'\\b','g'))??[]).length>1)continue
    const productionUses=sourceFiles.filter(p=>p!==path&&uses(sources.get(p),name)&&sources.get(p).split('\n').some(line=>uses(line,name)&&!/^\s*import\b/.test(line)&&!/^\s*export\s*\{/.test(line)&&!/^\s*export\s*\*\s*from/.test(line)&&!line.trimStart().startsWith('//')))
    if(productionUses.length)continue
    const testUses=verificationFiles.filter(p=>uses(sources.get(p),name))
    if(testUses.length)candidateSymbols.push({symbol:name,module:rel(path),verificationReferences:testUses.map(p=>relative(packageRoot,p).split(sep).join('/'))})
  }
}
console.log(JSON.stringify({testOnlyExportCandidates:candidateSymbols,limitations:'Lexical candidates only: aliases, member names, dynamic calls and public API require manual review.'},null,2))
const retired=['createSemanticCache','optionalMutationDecision','validatePropertyPlan','redFailureEvidence','cleanPlanningContext','normalizeTentativePlan','validatePlan','openTddStore','captureCheckpoint','prepareFrozenTestProposal','frozenProposalMode','restrictFrozenProposal','controlledTestRepair','qualifyFrozenGreenContinuation','publishSingleTestFile','semanticCacheKey','openSemanticAdvisoryCache','mintDefectProof','checkpointManifest','validateReplay','frozenStep']
const staleReferences=[...sources].filter(([path])=>!['tests/runner','tests/benchmarks','tools/release','tools/diagnostics'].some(dir=>path.startsWith(join(packageRoot,dir)+sep))&&!(path.startsWith(join(packageRoot,'tests/qualification')+sep)&&!path.endsWith('.test.mjs')&&!path.endsWith('.test.ts'))).flatMap(([path,source])=>retired.filter(name=>uses(source,name)).map(name=>({file:relative(packageRoot,path).split(sep).join('/'),symbol:name})))
if(staleReferences.length){console.error('Retired production/test contracts: '+JSON.stringify(staleReferences));process.exitCode=1}
