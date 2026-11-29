// Only used by the experimental parallel seal. No persistent worker or cache.
import { workerData } from 'node:worker_threads'
import { execFileSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
const { root,args,budget,control,output }=workerData
const state=new Int32Array(control),bytes=new Uint8Array(output)
const started=performance.now()
let status=1,message=''
try{
  const result=execFileSync('git',args,{cwd:root,timeout:budget,maxBuffer:64*1024*1024,windowsHide:true})
  if(result.length){
    status=2
    const end=result.indexOf(0)
    message='Git-ignored .NET input: '+result.subarray(0,end<0?result.length:end).toString('utf8')
  }
}catch(error){status=error?.code==='ETIMEDOUT'?4:3;message='hidden input Git scan failed: '+String(error)}
finally{
  const data=Buffer.from(message,'utf8').subarray(0,bytes.length)
  bytes.set(data)
  Atomics.store(state,1,data.length)
  Atomics.store(state,2,Math.ceil(performance.now()-started))
  Atomics.store(state,0,status)
  Atomics.notify(state,0)
}
