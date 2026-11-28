import {execFileSync,spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir,cpus,totalmem,release,platform} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'
const sizes=(process.argv[2]??'1000,10000,40000,100000').split(',').map(Number)
const iterations=Number(process.argv[3]??10),budget=Number(process.argv[4]??60000)
assert(sizes.length&&sizes.every(n=>Number.isInteger(n)&&n>=1&&n<=100000))
assert(Number.isInteger(iterations)&&iterations>=1&&iterations<=1000)
assert(Number.isInteger(budget)&&budget>=150&&budget<=60000)
const script=fileURLToPath(new URL('./benchmark-fingerprint.mjs',import.meta.url))
console.log(JSON.stringify({node:process.version,os:platform(),release:release(),cpu:cpus()[0]?.model,logicalCpus:cpus().length,memoryBytes:totalmem(),sizes,iterations,budget}))
let failed=false
for(const n of sizes){
  const root=mkdtempSync(join(tmpdir(),'dsh-fingerprint-scale-'))
  const git=args=>execFileSync('git',args,{cwd:root,timeout:600000,maxBuffer:64*1024*1024,windowsHide:true,stdio:['ignore','pipe','pipe']})
  try{
    git(['init','-q'])
    // Keep synthetic LF fixtures identical across platforms and avoid a warning per file.
    // These settings apply only to the disposable benchmark repository.
    git(['config','--local','core.autocrlf','false'])
    git(['config','--local','core.safecrlf','false'])
    for(let i=0;i<n;i++){
      const dir=join(root,'src',String(Math.floor(i/100)))
      if(i%100===0)mkdirSync(dir,{recursive:true})
      writeFileSync(join(dir,'file'+i+'.cs'),'// synthetic tracked C# input '+i+'\n')
    }
    const setupStarted=performance.now()
    git(['add','--all']);git(['-c','user.name=Benchmark','-c','user.email=benchmark@example.invalid','commit','-qm','Synthetic baseline'])
    console.log(JSON.stringify({phase:'git-fixture-setup',trackedFiles:n,elapsedMs:performance.now()-setupStarted}))
    for(const scenario of ['clean','dirty']){
      if(scenario==='dirty'){
        writeFileSync(join(root,'src','0','file0.cs'),'// synthetic changed C# input 0\n')
        writeFileSync(join(root,'untracked.cs'),'// synthetic untracked input\n')
      }
      console.log(JSON.stringify({scenario,trackedFiles:n}))
      const result=spawnSync(process.execPath,['--experimental-strip-types',script,root,String(iterations),String(budget)],{stdio:'inherit',windowsHide:true})
      if(result.error||result.status!==0)failed=true
    }
  }catch(error){
    failed=true
    console.error(JSON.stringify({phase:'fixture-setup-or-run',trackedFiles:n,error:String(error),code:error.code??null}))
  }finally{rmSync(root,{recursive:true,force:true})}
}
if(failed)process.exitCode=1
