// Static import boundary check. Not a runtime or security qualification.
import {readFileSync,readdirSync,existsSync,statSync} from 'node:fs'
import {dirname,join,resolve,relative,sep} from 'node:path'
import {fileURLToPath} from 'node:url'
const src=fileURLToPath(new URL('../src/',import.meta.url))
const walk=dir=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(join(dir,e.name)):[join(dir,e.name)])
const seeds=['core','contracts','dotnet'].flatMap(dir=>walk(join(src,dir))).filter(p=>/\.(ts|mjs|js)$/.test(p))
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
  const imports=[...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"]([^'"]+)['"]/g)].map(m=>m[1])
  for(const spec of imports){
    if(spec.startsWith('@deepseek-ai/')||spec.startsWith('@opencode/'))errors.push(local+' imports host SDK '+spec)
    if(!spec.startsWith('.'))continue
    const target=resolve(dirname(path),spec)
    if(!target.startsWith(src+sep))continue
    if(!existsSync(target)||!statSync(target).isFile()){errors.push(local+' missing import '+spec);continue}
    if(/\.(ts|mjs|js)$/.test(target))visit(target)
  }
}
for(const path of seeds)visit(path)
console.log(JSON.stringify({seeds:seeds.length,visited:visited.size,errors},null,2))
if(errors.length)process.exitCode=1
