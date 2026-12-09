// Tiny deterministic bundler for the fixed, dependency-free CommonJS GUI modules.
// Desktop provides GUI SDK and Solid. No TSX/Vite/npm registry access is needed.
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {Script} from 'node:vm'
export function bundleDesktopGui(sourceDir){
  const wrap=(name,prelude='')=>'(function(){const module={exports:{}};const exports=module.exports;\n'+prelude+'\n'+readFileSync(join(sourceDir,name),'utf8')+'\nreturn module.exports})()'
  const source="'use strict';\nconst createHandoffView="+wrap('../../core/ui/handoff-view.cjs')+";\nconst view="+wrap('handoff-desktop-model.cjs',"const require=name=>{if(name!=='../../core/ui/handoff-view.cjs')throw Error('Unexpected GUI dependency: '+name);return createHandoffView};")+";\nconst rpc="+wrap('handoff-rpc.cjs')+";\n"+readFileSync(join(sourceDir,'gui-entry.cjs'),'utf8')
  new Script(source,{filename:'gui-experimental.cjs'})
  return source
}
export function buildDesktopGui(sourceDir,output){
  const source=bundleDesktopGui(sourceDir)
  mkdirSync(dirname(output),{recursive:true});writeFileSync(output,source)
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
  const source=fileURLToPath(new URL('../../src/adapters/opencode/',import.meta.url))
  buildDesktopGui(source,fileURLToPath(new URL('../../dist/gui-experimental.cjs',import.meta.url)))
}
