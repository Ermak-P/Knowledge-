// One test inventory for npm, coverage and qualification. Fail closed on drift.
import {readFileSync,readdirSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {join,relative,resolve,sep} from 'node:path'
const root=fileURLToPath(new URL('../',import.meta.url))
export const suites=Object.freeze(JSON.parse(readFileSync(join(root,'scripts','test-suites.json'),'utf8')))
const walk=dir=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(join(dir,e.name)):[join(dir,e.name)])
export function validateInventory(){
  const actual=walk(join(root,'tests')).filter(p=>/\.test\.(ts|mjs|js)$/.test(p)).map(p=>relative(root,p).split(sep).join('/')).sort()
  const known=new Set(Object.values(suites).flat())
  const missing=actual.filter(p=>!known.has(p)),stale=[...known].filter(p=>!actual.includes(p))
  if(missing.length||stale.length)throw Error('Test inventory drift: '+JSON.stringify({missing,stale}))
  for(const [name,files] of Object.entries(suites))if(!files.length||new Set(files).size!==files.length)throw Error('Empty or duplicate test suite: '+name)
  return {files:actual.length,suites:Object.keys(suites).length}
}
export function testArguments(name){
  if(!Object.hasOwn(suites,name))throw Error('Unknown test suite: '+name)
  return ['--experimental-strip-types','--test',...(name==='test:systematic-native'?['--test-concurrency=1']:[]),...suites[name]]
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
  const inventory=validateInventory(),name=process.argv[2]??'test'
  if(name==='--inventory')console.log(JSON.stringify(inventory))
  else {
    const result=spawnSync(process.execPath,testArguments(name),{cwd:root,stdio:'inherit',env:process.env})
    if(result.error)throw result.error
    process.exitCode=result.status??1
  }
}
