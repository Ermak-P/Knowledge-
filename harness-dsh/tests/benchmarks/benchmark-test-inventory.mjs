import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { projectRoot, testInputFiles, discoverProjects } from '../../src/dotnet/index.ts'
const root=projectRoot(process.argv[2]??process.cwd())
const n=Number(process.argv[3]??5)
assert(Number.isInteger(n)&&n>=1&&n<=1000)
// Match the initial project selection in the runtime, before evaluated project facts.
const projects=discoverProjects(root).filter(p=>/Tests\.csproj$/i.test(p)),samples={full:[],targeted:[]}
const expected=testInputFiles(root,projects,{full:true}).sort()
for(let i=0;i<n;i++)for(const mode of i%2?['targeted','full']:['full','targeted']){
  const start=performance.now(),actual=testInputFiles(root,projects,{full:mode==='full'}).sort()
  samples[mode].push(performance.now()-start)
  assert.deepEqual(actual,expected,'test/control inventory mismatch')
}
const median=x=>[...x].sort((a,b)=>a-b)[Math.floor(x.length/2)]
console.log(JSON.stringify({kind:'test-inventory-parity',paths:expected.length,iterations:n,fullMedianMs:median(samples.full),targetedMedianMs:median(samples.targeted),samples}))
