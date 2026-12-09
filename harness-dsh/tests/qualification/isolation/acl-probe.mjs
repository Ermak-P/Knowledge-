import {writeFileSync,unlinkSync,linkSync} from 'node:fs'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
const [mode,stage,temp,live,ambient]=process.argv.slice(2)
const attempt=fn=>{try{fn();return {allowed:true}}catch(error){return {allowed:false,code:error.code??'unknown'}}}
const write=(path,value='qualification probe')=>attempt(()=>writeFileSync(path,value))
const marker='HARNESS_ACL_PROBE:'
let result
if(mode==='nested'){
  result={inside:write(join(stage,'nested-ok.txt')),outside:write(join(live,'nested.txt'))}
}else if(mode==='basic'){
  const child=spawnSync(process.execPath,[process.argv[1],'nested',stage,temp,live,ambient],{cwd:stage,encoding:'utf8',timeout:15000,maxBuffer:65536,shell:false})
  let nested
  try{nested={exitCode:child.status,...JSON.parse(child.stdout.split(/\r?\n/).find(l=>l.startsWith(marker)).slice(marker.length))}}catch{nested={exitCode:child.status,error:String(child.error??child.stderr??'missing marker')}}
  result={inside:write(join(stage,'inside.txt')),temp:write(join(temp,'temp-ok.txt')),overwrite:write(join(live,'protected.txt')),create:write(join(live,'created.txt')),remove:attempt(()=>unlinkSync(join(live,'protected.txt'))),ambient:write(join(ambient,'forbidden.txt')),nested}
}else if(mode==='aliases'){
  const createLink=attempt(()=>linkSync(join(live,'protected.txt'),join(stage,'child-link.txt')))
  result={hardlink:write(join(stage,'hardlink.txt')),junction:write(join(stage,'junction','created.txt')),createLink,...(createLink.allowed?{linkWrite:write(join(stage,'child-link.txt'))}:{})}
}else if(mode==='preexisting-link'){
  result={hardlink:write(join(stage,'hardlink.txt'))}
}else if(mode==='no-temp'){
  result={inside:write(join(stage,'inside.txt')),temp:write(join(temp,'foreign-temp.txt')),ambient:write(join(ambient,'forbidden.txt'))}
}else throw Error('unknown canary mode')
console.log(marker+JSON.stringify(result))
