import {execFileSync,spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants as fsConstants,existsSync,lstatSync,realpathSync,openSync,closeSync} from 'node:fs'
import {performance} from 'node:perf_hooks'
import {fileURLToPath} from 'node:url'
import {hashFiles} from './discovery/workspace-paths.ts'
import {budgetError,contentTimeout,fingerprintTimeout} from '../core/recovery/fingerprint-recovery.ts'
import {sealInventory,createIndexSeal} from '../core/workspace/seal-inventory.ts'
import {resolve,relative,sep} from 'node:path'

// Supplement stalegreen's Git-content snapshot with file identity and change times.
// Git can hide changes to assume-unchanged and skip-worktree entries.
// Retain only run-local, weakly referenced diagnostic data. Never serialize
// per-file metadata into a public receipt or reuse it as acceptance evidence.
const sealDetails=new WeakMap()
// An exact full seal already enumerated tracked, untracked and ignored
// build inputs twice; only Git-visible paths qualify as authored targets.
// Only the original live snapshot for this root can answer membership;
// projected, serialized and foreign snapshots cannot.
export function sealedPathMembership(root,fingerprint,path){
  const detail=sealDetails.get(fingerprint)
  if(!detail?.full||!fingerprint.available||detail.root!==realpathSync.native(root))return undefined
  const {paths}=detail.seal
  let low=0,high=paths.length
  while(low<high){const mid=(low+high)>>>1;if(paths[mid]<path)low=mid+1;else high=mid}
  return paths[low]===path&&detail.seal.membership[low]!=='I'
}
// Only an authorized, byte-verified task-local rollback may use this
// comparison. Normal build/test/review freshness requires the full seal.
// Git membership and index entries must still match.
export function sameOwnedRollbackContent(before,after){
  if(!before?.available||!after?.available)return false
  const a=sealDetails.get(before),b=sealDetails.get(after)
  if(!a||!b||a.content!==b.content)return false
  const x=a.seal,y=b.seal
  return x.paths.length===y.paths.length&&x.paths.every((p,i)=>p===y.paths[i]&&x.membership?.[i]===y.membership?.[i]&&x.indexEntries?.get(p)===y.indexEntries?.get(p))
}
const sealReadFlags=fsConstants.O_RDONLY|(fsConstants.O_NOFOLLOW??0)|(fsConstants.O_NONBLOCK??0)
export function describeSealChanges(before,after,limit=5,onChange=undefined){
  if(!before||!after)return ''
  if(before.strategy!==after.strategy)return 'seal strategy changed'
  const changes=[]
  let i=0,j=0,count=0
  const fields=['presence','volume','file identity','attributes','size','creation time','write time','change time']
  const membership=code=>code==='H'?'tracked':code==='?'?'untracked':code==='I'?'ignored input':''
  const pathChange=(action,code,path)=>[action,membership(code)].filter(Boolean).join(' ')+': '+path
  while(i<before.paths.length||j<after.paths.length){
    const a=before.paths[i],b=after.paths[j]
    let change,changedPath
    if(a===undefined||b!==undefined&&b<a){changedPath=b;change=pathChange('added',after.membership?.[j],b);j++}
    else if(b===undefined||a<b){changedPath=a;change=pathChange('removed',before.membership?.[i],a);i++}
    else{
      let metadata
      if(before.records instanceof Uint8Array&&after.records instanceof Uint8Array){
        const x=before.records.subarray(i*64,i*64+64),y=after.records.subarray(j*64,j*64+64)
        const changed=[]
        for(let k=0;k<8;k++)if(!x.subarray(k*8,k*8+8).every((v,n)=>v===y[k*8+n]))changed.push(fields[k])
        if(changed.length)metadata='metadata changed ('+changed.join(', ')+')'
      }else if(before.records[i]!==after.records[j])metadata='metadata changed'
      const previous=membership(before.membership?.[i]),current=membership(after.membership?.[j])
      const gitChange=previous&&current&&previous!==current?'Git membership changed ('+previous+' to '+current+')':null
      const indexChange=!gitChange&&before.indexEntries?.get(a)!==after.indexEntries?.get(a)?'Git index changed':null
      if(gitChange||indexChange||metadata){changedPath=a;change=[gitChange,indexChange,metadata].filter(Boolean).join(', ')+': '+a}
      i++;j++
    }
    if(change){count++;onChange?.(changedPath);if(changes.length<limit)changes.push(change)}
  }
  return count?count+' path(s): '+changes.join('; ')+(count>changes.length?'; more omitted':''):''
}
// Only live snapshots of the same workspace and exact scope can identify changed paths.
// A diagnostic string (including its reporting limit) is never an authorization input.
export function workspaceChangedPaths(before,after,ownedPaths=[],allowScoped=false){
  if(!before?.available||!after?.available||!before.tree||!after.tree)return undefined
  const a=sealDetails.get(before),b=sealDetails.get(after)
  if(!a||!b||(!allowScoped&&(!a.full||!b.full))||a.scope!==b.scope||a.root!==b.root||a.seal.strategy!==b.seal.strategy||a.seal.ignoredDigest!==b.seal.ignoredDigest)return undefined
  const paths=new Set<string>(),owned=new Set(ownedPaths)
  describeSealChanges(a.seal,b.seal,0,p=>paths.add(p))
  // An agent may author exact worktree bytes, never change their Git index.
  for(const [path,index] of a.seal.indexEntries)if(b.seal.indexEntries.get(path)!==index){if(owned.has(path))return undefined;paths.add(path)}
  for(const [path,index] of b.seal.indexEntries)if(a.seal.indexEntries.get(path)!==index){if(owned.has(path))return undefined;paths.add(path)}
  if(!paths.size&&before.tree!==after.tree)return undefined
  return [...paths].filter(path=>!owned.has(path)).sort()
}
export function describeFingerprintDifference(before,after,limit=5){
  if(!before?.available||!before.tree||!after?.available||!after.tree)return 'fingerprint unavailable: '+String(!before?.available?before?.reason??'before snapshot':after?.reason??'after snapshot').slice(0,1200)
  if(before.tree===after.tree)return 'comparison rejected identical tree digests'
  const a=sealDetails.get(before),b=sealDetails.get(after)
  if(a&&b){
    const content=a.content!==b.content?'content digest changed':'content digest unchanged'
    const paths=describeSealChanges(a.seal,b.seal,limit)
    return content+(paths?'; '+paths:a.seal.digest!==b.seal.digest?'; metadata seal changed (path detail unavailable)':a.content!==b.content?'; metadata unchanged; per-path content evidence unavailable':'')
  }
  return 'tree digest changed (per-path evidence unavailable)'
}
export function describeInputChanges(before,after,limit=5){
  const paths=[...new Set([...before.keys(),...after.keys()])].sort()
  const differences=[]
  for(const path of paths){
    const a=before.get(path),b=after.get(path)
    if(a===b)continue
    differences.push((a===undefined||a==='missing'?'added: ':b===undefined||b==='missing'?'removed: ':'content changed: ')+path)
  }
  return differences.length?differences.length+' path(s): '+differences.slice(0,limit).join('; ')+(differences.length>limit?'; more omitted':''):'digest changed (path detail unavailable)'
}
function workspaceSeal(root,excluded,budgetMs,started,metrics,strategy,previous=undefined){
  const checkBudget=()=>{
    const remaining=budgetMs-(performance.now()-started)
    if(remaining<1)throw budgetError()
    return Math.ceil(remaining)
  }
  const git=args=>{
    metrics.operation=args.includes('--ignored')?'git-ignored':'git-index'
    metrics.sealGitCommands++
    const start=performance.now()
    try{return execFileSync('git',args,{cwd:root,timeout:checkBudget(),maxBuffer:64*1024*1024,windowsHide:true}).toString('utf8').split('\0').filter(Boolean)}
    finally{metrics.sealGitMs+=performance.now()-start}
  }
  const dotnetInputs=['*.cs','*.fs','*.vb','*.*proj','*.props','*.targets','*.sln','*.slnx','*.runsettings','global.json','NuGet.Config']
  const generatedDirs=['bin','obj','node_modules','TestResults']
  const hiddenArgs=['ls-files','--others','--ignored','--exclude-standard','-z','--',
    ...dotnetInputs.map(pattern=>':(glob,icase)**/'+pattern),
    ...generatedDirs.map(dir=>':(exclude,glob,icase)**/'+dir+'/**'),
  ]
  const helper=fileURLToPath(new URL('../native/workspace-seal-win-x64-v3.exe',import.meta.url))
  const hasNative=process.platform==='win32'&&process.arch==='x64'&&strategy!=='legacy'&&existsSync(helper)
  // Git ignore rules describe source-control membership, not build relevance.
  // Observe ignored .NET inputs rather than rejecting their mere presence.
  // Both inventories are collected again after the content snapshot.
  const indexRows=git(['ls-files','-v','--stage','-z','--cached','--others','--exclude-standard']).concat(git(hiddenArgs).map(path=>'I '+path))
  // Independently enumerate twice; share parsing only for identical ordered
  // records within this computation, never file metadata or hidden scans.
  let indexEntries,indexDigest,inventory
  if(previous?.indexRows?.length===indexRows.length&&indexRows.every((row,i)=>row===previous.indexRows[i])){
    indexEntries=previous.indexEntries;indexDigest=previous.indexDigest
    inventory={paths:previous.paths,membership:previous.membership,reused:true}
    metrics.sealIndexParseReuses++
  }else{
    const paths=new Map()
    indexEntries=new Map()
    const indexHash=createIndexSeal()
    for(const entry of indexRows){
      if(entry.startsWith('I ')){
        paths.set(entry.slice(2),'I')
        continue
      }
      if(entry.startsWith('? ')){
        const path=entry.slice(2)
        if(!excluded(path))paths.set(path,'?')
        continue
      }
      const separator=entry.indexOf('\t')
      const path=entry.slice(separator+1)
      const index=entry.slice(0,separator)
      if(separator<0||!/^H [0-7]{6} [a-f0-9]{40}(?:[a-f0-9]{24})? 0$/.test(index))throw Error('unsupported Git index state: '+path)
      // Keep staging independent from worktree content. A dirty worktree can
      // mask a staged change in Stalegreen's content digest.
      indexEntries.set(path,index)
      indexHash.append(entry)
      if(!excluded(path))paths.set(path,'H')
    }
    indexDigest=indexHash.digest()
    metrics.sealIndexHashBatches+=indexHash.batches()
    inventory=sealInventory(paths,previous)
  }
  const sorted=inventory.paths,membership=inventory.membership
  // Reuse the existing byte hash used for frozen inputs. Ignored paths stay
  // outside the authorized write/criterion scope, including scoped rollbacks.
  metrics.operation='ignored-input-content'
  checkBudget()
  const ignored=sorted.filter((_,i)=>membership[i]==='I')
  const ignoredDigest=ignored.length?hashFiles(root,ignored,undefined,{check:checkBudget,maxBytes:1024*1024*1024}):''
  checkBudget()
  if(inventory.reused)metrics.sealInventoryReuses=(metrics.sealInventoryReuses??0)+1
  const explicitNative=['native','combined','parallel','directory'].includes(strategy)
  const useNative=hasNative&&(explicitNative||sorted.length>=1000)
  if(explicitNative&&!useNative)throw Error('native workspace seal helper v3 unavailable; update the complete checkout, including src/native/workspace-seal-win-x64-v3.exe')
  if(useNative){
    metrics.operation='native-seal'
    metrics.sealStrategy=strategy==='auto'?'directory':strategy
    const start=performance.now()
    const input=inventory.reused&&previous?.encodedPaths?previous.encodedPaths:Buffer.from(sorted.length?sorted.join('\0')+'\0':'','utf8')
    const mode=metrics.sealStrategy==='directory'?'directory':['combined','parallel'].includes(strategy)?'combined':null
    let result
    try{result=spawnSync(helper,[root,...(mode?[mode]:[])],{input,timeout:checkBudget(),maxBuffer:64*1024*1024,windowsHide:true,shell:false})}
    finally{metrics.sealNativeMs+=performance.now()-start}
    // Unsupported local filesystem: keep the original conservative implementation.
    // Never fall back after a metadata/read/path/canonicalization error.
    if(result.error)throw Object.assign(new Error('native workspace seal failed: '+String(result.error)),{code:result.error.code})
    if(result.status===0){
      if(result.stdout.length!==sorted.length*64)throw Error('invalid native workspace seal response')
      metrics.sealPathsInspected+=sorted.length
      checkBudget()
      return {digest:createHash('sha256').update('dsh-native-seal-v2\0').update(input).update(result.stdout).update(membership).update(indexDigest).update(ignoredDigest).digest('hex'),strategy:metrics.sealStrategy,paths:sorted,records:result.stdout,membership,indexEntries,indexRows,indexDigest,ignoredDigest,encodedPaths:input}
    }
    if(result.status!==3||explicitNative)throw Error('native workspace seal failed: '+String(result.stderr).slice(0,1000))
  }
  metrics.sealStrategy='legacy'
  metrics.operation='legacy-seal'
  const hash=createHash('sha256'),records=[]
  for(const path of sorted){
    checkBudget()
    metrics.sealPathsInspected++
    const file=resolve(root,path)
    let stat
    try{stat=lstatSync(file,{bigint:true})}catch(error){
      if(error.code!=='ENOENT')throw error
    }
    if(stat){
      if(!stat.isFile()||relative(root,realpathSync.native(file)).split(sep).join('/')!==path)throw Error('workspace input is not a regular in-tree file: '+path)
      // Git may trust the index when a tracked file has not changed. Open
      // the working input explicitly so unreadable inputs always fail closed.
      closeSync(openSync(file,sealReadFlags))
    }
    const record=JSON.stringify([path,...(stat?[stat.dev,stat.ino,stat.mode,stat.size,stat.mtimeNs,stat.ctimeNs].map(String):[])])
    records.push(record)
    if(records.length%512===0)hash.update(records.slice(-512).join(''))
  }
  checkBudget()
  if(records.length%512)hash.update(records.slice(-(records.length%512)).join(''))
  return {digest:hash.update('\0').update(membership).update(indexDigest).update(ignoredDigest).digest('hex'),strategy:metrics.sealStrategy,paths:sorted,records,membership,indexEntries,indexRows,indexDigest,ignoredDigest}
}

export function createWorkspaceFingerprint(root,stalegreen,defaultBudgetMs=5000,onMetrics=undefined,options={}){
  // Cache only sorted path names, membership and encoding, never a seal or metadata.
  const inventories=new Map()
  return (ignore=[],budgetMs=defaultBudgetMs)=>{
    const started=performance.now(),strategy=options.strategy??'auto',metrics={budgetMs,requestedStrategy:strategy,stage:'root',operation:'canonical-root',sealGitCommands:0,sealIndexHashBatches:0,sealIndexParseReuses:0,sealGitMs:0,sealPathsInspected:0,sealBeforeMs:0,stalegreenMs:0,sealAfterMs:0,sealNativeMs:0,sealStrategy:null,available:false,retryableTimeout:false,reason:null}
    const timed=(key,fn)=>{const start=performance.now();try{return fn()}finally{metrics[key]+=performance.now()-start}}
    try{
      if(!Number.isFinite(budgetMs)||budgetMs<=0)throw budgetError('invalid fingerprint budget')
      // Windows temp paths may contain DOS 8.3 names, junctions or alternate spelling.
      // Resolve the root before comparing native real paths of its descendants.
      const canonicalRoot=realpathSync.native(root)
      metrics.stage='seal-before'
      const inventoryKey=JSON.stringify(ignore),previousInventory=inventories.get(inventoryKey),excluded=stalegreen.pathIgnorer(ignore)
      const seal=timed('sealBeforeMs',()=>workspaceSeal(canonicalRoot,excluded,budgetMs,started,metrics,strategy,previousInventory))
      metrics.stage='content';metrics.operation='stalegreen'
      const remaining=Math.floor(budgetMs-(performance.now()-started))
      if(remaining<1)throw budgetError()
      const fp=timed('stalegreenMs',()=>stalegreen.computeFingerprint(canonicalRoot,{budgetMs:remaining,ignore,maxRehashFiles:100000,maxRehashBytes:1024*1024*1024}))
      if(!fp?.available||!fp.tree){
        metrics.reason=String(fp?.reason??'fingerprint content unavailable').slice(0,2000)
        metrics.retryableTimeout=contentTimeout(fp?.reason)
        return {...fp,available:false,tree:null,reason:metrics.reason,retryableTimeout:metrics.retryableTimeout}
      }
      metrics.stage='seal-after'
      const after=timed('sealAfterMs',()=>workspaceSeal(canonicalRoot,excluded,budgetMs,started,metrics,strategy,seal))
      metrics.stage='compare';metrics.operation='compare-seals'
      if(seal.digest!==after.digest)throw Error('workspace changed during fingerprint: '+(describeSealChanges(seal,after)||'seal digest mismatch'))
      if(performance.now()-started>=budgetMs)throw budgetError()
      metrics.stage='complete';metrics.available=true
      const content=seal.ignoredDigest?fp.tree+':'+seal.ignoredDigest:fp.tree
      const result={...fp,tree:content+':'+seal.digest}
      inventories.delete(inventoryKey)
      inventories.set(inventoryKey,{paths:after.paths,membership:after.membership,encodedPaths:after.encodedPaths})
      if(inventories.size>4)inventories.delete(inventories.keys().next().value)
      delete after.indexRows;delete after.indexDigest
      sealDetails.set(result,{content,seal:after,root:canonicalRoot,full:ignore.length===0,scope:inventoryKey})
      return result
    }catch(error){
      metrics.reason=String(error).slice(0,2000);metrics.retryableTimeout=fingerprintTimeout(error)
      return {available:false,tree:null,reason:metrics.reason,retryableTimeout:metrics.retryableTimeout}
    }
    finally{const totalMs=performance.now()-started;try{onMetrics?.({...metrics,totalMs,remainingMs:Math.max(0,budgetMs-totalMs)})}catch{}}
  }
}
