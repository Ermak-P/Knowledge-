import {execFileSync,spawnSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir,cpus,totalmem,release,platform} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'
const sizes=(process.argv[2]??'1000,10000,40000,100000').split(',').map(Number)
const iterations=Number(process.argv[3]??10),budget=Number(process.argv[4]??60000)
assert(sizes.length&&sizes.every(n=>Number.isInteger(n)&&n>=1&&n<=100000))
assert(Number.isInteger(iterations)&&iterations>=1&&iterations<=1000)
assert(Number.isInteger(budget)&&budget>=150&&budget<=60000)
const strategies=(process.argv[5]??'auto').split(',')
assert(strategies.every(x=>['auto','legacy','native','combined','parallel','directory'].includes(x)))
const script=fileURLToPath(new URL('./benchmark-fingerprint.mjs',import.meta.url))
console.log(JSON.stringify({node:process.version,os:platform(),release:release(),cpu:cpus()[0]?.model,logicalCpus:cpus().length,memoryBytes:totalmem(),sizes,iterations,budget,strategies}))
let failed=false
for(const n of sizes){
  const root=mkdtempSync(join(tmpdir(),'dsh-fingerprint-scale-'))
  const git=(args,input)=>execFileSync('git',args,{cwd:root,input,timeout:600000,maxBuffer:64*1024*1024,windowsHide:true,stdio:[input===undefined?'ignore':'pipe','pipe','pipe']})
  try{
    const setupStarted=performance.now()
    git(['init','-q','-b','main'])
    // Keep synthetic LF fixtures identical across platforms and avoid a warning per file.
    // These settings apply only to the disposable benchmark repository.
    git(['config','--local','core.autocrlf','false'])
    git(['config','--local','core.safecrlf','false'])
    // Import synthetic blobs and check out a real index/worktree in parallel.
    // The setup is outside measured fingerprint timings.
    const commands=[]
    for(let i=0;i<n;i++){
      const content='// synthetic tracked C# input '+i+'\n'
      commands.push('blob\nmark :'+(i+1)+'\ndata '+Buffer.byteLength(content)+'\n'+content+'\n')
    }
    const message='Synthetic baseline'
    commands.push('commit refs/heads/main\ncommitter Benchmark <benchmark@example.invalid> 1700000000 +0000\ndata '+Buffer.byteLength(message)+'\n'+message+'\n')
    for(let i=0;i<n;i++)commands.push('M 100644 :'+(i+1)+' src/'+Math.floor(i/100)+'/file'+i+'.cs\n')
    commands.push('\ndone\n')
    git(['fast-import','--quiet'],commands.join(''))
    git(['-c','checkout.workers=0','reset','--hard','HEAD'])
    assert.equal(git(['ls-files','-z']).toString('utf8').split('\0').filter(Boolean).length,n)
    assert.equal(git(['status','--porcelain']).toString('utf8'),'')
    console.log(JSON.stringify({phase:'fixture-setup',trackedFiles:n,elapsedMs:performance.now()-setupStarted}))
    for(const scenario of ['clean','dirty']){
      if(scenario==='dirty'){
        writeFileSync(join(root,'src','0','file0.cs'),'// synthetic changed C# input 0\n')
        writeFileSync(join(root,'untracked.cs'),'// synthetic untracked input\n')
      }
      const results={}
      for(const strategy of strategies){
        console.log(JSON.stringify({scenario,trackedFiles:n,strategy}))
        const result=spawnSync(process.execPath,['--experimental-strip-types',script,root,String(iterations),String(budget),strategy],{encoding:'utf8',maxBuffer:64*1024*1024,windowsHide:true})
        if(result.stdout)process.stdout.write(result.stdout)
        if(result.stderr)process.stderr.write(result.stderr)
        if(result.error||result.status!==0){failed=true;continue}
        results[strategy]=JSON.parse(result.stdout)
      }
      for(const candidate of ['native','combined','parallel','directory'].filter(x=>results.legacy&&results[x])){
        const before=results.legacy,after=results[candidate]
        const speedup=before.medianMs/after.medianMs
        const comparison={candidate,scenario,trackedFiles:n,legacyMedianMs:before.medianMs,nativeMedianMs:after.medianMs,
          legacyP95Ms:before.p95Ms,nativeP95Ms:after.p95Ms,speedup,
          target5x:speedup>=5,targetMedian:after.medianMs<1000,targetP95:after.p95Ms<2000}
        console.log(JSON.stringify({comparison}))
        if(process.argv.includes('--require-speedup')&&n>=40000&&
          (!comparison.target5x||!comparison.targetMedian||!comparison.targetP95))failed=true
      }
    }
  }catch(error){
    failed=true
    console.error(JSON.stringify({phase:'fixture-setup-or-run',trackedFiles:n,error:String(error)}))
  }finally{rmSync(root,{recursive:true,force:true})}
}
if(failed)process.exitCode=1
