import assert from 'node:assert/strict'
import {performance} from 'node:perf_hooks'
import {cpus,platform,arch} from 'node:os'
import {resolveRedSelectors} from '../../src/reprolab/red-verifier.ts'
import {createTestPathMatcher} from '../../src/dotnet/testing/test-inventory.ts'
import {linearRedSelectors,linearTestPath} from '../../tests/fixtures/inventory-oracles.mjs'

const iterations=Number(process.argv[2]??7)
assert(Number.isInteger(iterations)&&iterations>=3&&iterations<=50)
const median=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)]
function compare(name,before,after,details){
  assert.deepEqual(after(),before(),'different results: '+name)
  const times=[[],[]],fns=[before,after]
  // Alternate ordering to reduce cache/JIT bias; exclude fixture setup.
  for(let i=0;i<iterations;i++)for(const j of i%2?[1,0]:[0,1]){
    const started=performance.now(),value=fns[j]()
    times[j].push(performance.now()-started)
    if(value===undefined)throw Error('missing benchmark output')
  }
  const beforeMs=median(times[0]),afterMs=median(times[1])
  console.log(JSON.stringify({name,...details,iterations,beforeMs,afterMs,speedup:beforeMs/afterMs,baselineSamples:times[0],optimizedSamples:times[1]}))
}
console.log(JSON.stringify({node:process.version,platform:platform(),arch:arch(),cpu:cpus()[0]?.model,scope:'In-memory algorithm timings only; excludes Git, filesystem I/O, SDK and LLM'}))
const rows=Array.from({length:38000},(_,i)=>({name:'Case '+i,method:'N.Tests.Case'+i}))
for(const count of [1,8,64,256]){
  const expected=Array.from({length:count},(_,i)=>({name:i%2===0?'Case '+i:'N.Tests.Case'+i}))
  compare('red-selectors',()=>linearRedSelectors(expected,rows),()=>resolveRedSelectors(expected,rows),{rows:rows.length,selectors:count})
}
const paths=Array.from({length:38000},(_,i)=>'src/area'+(i%400)+'/feature'+(i%7)+'/file'+i+(i%9===0?'.props':'.cs'))
for(const count of [1,16,128]){
  const projects=Array.from({length:count},(_,i)=>'src/area'+(i*3)+'/Fixture.csproj')
  compare('test-path-classification',()=>paths.filter(p=>linearTestPath(p,projects)),()=>paths.filter(createTestPathMatcher(projects)),{paths:paths.length,projects:count})
}
