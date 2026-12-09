// All coverage entry points share the exact test inventory.
import {readFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {join,resolve} from 'node:path'
import {testArguments,validateInventory} from './run-tests.mjs'
const root=fileURLToPath(new URL('../../',import.meta.url))
export const profiles=Object.freeze(JSON.parse(readFileSync(new URL('./coverage-profiles.json',import.meta.url),'utf8')))
export function coverageCommand(profile='unit',node=process.execPath,c8=undefined){
  if(!Object.hasOwn(profiles,profile))throw Error('Unknown coverage profile: '+profile)
  const spec=profiles[profile],args=testArguments(spec.suite)
  if(spec.engine==='node')return {command:node,args:[...spec.flags,...args]}
  if(spec.engine!=='c8')throw Error('Unknown coverage engine')
  if(!c8){
    const directory=join(root,'node_modules','c8')
    const pkg=JSON.parse(readFileSync(join(directory,'package.json'),'utf8'))
    c8=join(directory,typeof pkg.bin==='string'?pkg.bin:pkg.bin.c8)
  }
  return {command:node,args:[c8,...spec.flags,node,...args]}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  validateInventory()
  const {command,args}=coverageCommand(process.argv[2]??'unit')
  const result=spawnSync(command,args,{cwd:root,stdio:'inherit',env:process.env})
  if(result.error)throw result.error
  process.exitCode=result.status??1
}
