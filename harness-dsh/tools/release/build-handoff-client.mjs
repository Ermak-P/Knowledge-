// No network, React installation, TypeScript or bundler dependency. DSH supplies
// the shared React module; this factory is the documented browser bundle format.
import {writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'

export async function buildHandoffClient(root,output=join(root,'src/adapters/dsh/ui/client.js')){
  const load=path=>import(pathToFileURL(join(root,path)).href)
  const [{createHandoffClient},{mountHandoffPanel},{default:createHandoffView}]=await Promise.all([
    load('src/adapters/dsh/ui/client-entry.js'),load('src/adapters/dsh/handoff-client.js'),load('src/core/ui/handoff-view.cjs')
  ])
  const bundle='window.__ModuleLoader__.load({id:"harness-dsh-ui",factory:function(require){return ('+createHandoffClient.toString()+')(require,('+mountHandoffPanel.toString()+'),('+createHandoffView.toString()+'));}});\n'
  writeFileSync(output,bundle)
  return output
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(await buildHandoffClient(fileURLToPath(new URL('../..',import.meta.url))))
