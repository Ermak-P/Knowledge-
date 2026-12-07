import assert from 'node:assert/strict'
import {test} from 'node:test'
import {resolveRedSelectors} from '../../src/reprolab/red-verifier.ts'
import {createTestPathMatcher,isTestPath} from '../../src/dotnet/testing/test-inventory.ts'
import {linearRedSelectors,linearTestPath} from '../fixtures/inventory-oracles.mjs'

const fillers=n=>Array.from({length:n},(_,i)=>({name:'filler '+i,method:'Other.Suite.Case'+i}))
const selectors=n=>Array.from({length:n},(_,i)=>({name:'unique '+i}))
const pad=selectors(8)
const compare=(expected,rows)=>assert.deepEqual(resolveRedSelectors(expected,rows),linearRedSelectors(expected,rows))

test('indexed RED preserves order, missing entries, exact method identity and singleton union deduplication',()=>{
  const rows=[{name:'T.Same',method:'T.Same'},{name:'case 1',method:'T.Param'},{name:'case 2',method:'T.Param'},{name:'no method'},...fillers(256)]
  const expected=[...pad,{name:'T.Same'},{name:'T.Param',caseCount:2},{name:'no method'},{name:'Same'},{name:'T.SameX'}]
  compare(expected,rows);compare(expected,[...rows].reverse())
  assert.deepEqual(resolveRedSelectors(expected,rows).selected.slice(8).map(x=>x.indexes),[[0],[1,2],[3],[],[]])
})

test('indexed RED rejects overlap, ambiguity, and both too few and too many rows with unchanged diagnostics',()=>{
  const rows=[{name:'case 1',method:'T.Param'},{name:'case 2',method:'T.Param'},{name:'T.Other',method:'T.A'},{name:'different',method:'T.Other'},...fillers(256)]
  for(const tail of [[{name:'T.Param',caseCount:2},{name:'case 1'}],[{name:'case 1'},{name:'T.Param',caseCount:2}],[{name:'T.Other'}],[{name:'T.Param',caseCount:1}],[{name:'T.Param',caseCount:3}],[{name:'T.Param'}],[{name:'T.Param',caseCount:2},{name:'T.Param',caseCount:2}]]){
    const expected=[...pad,...tail]
    compare(expected,rows);assert.ok(resolveRedSelectors(expected,rows).reason)
  }
  // Method-only selectors must not count another row's display-name alias.
  compare([...pad,{name:'T.Other',caseCount:1}],rows)
  assert.deepEqual(resolveRedSelectors([...pad,{name:'T.Other',caseCount:1}],rows).selected.at(-1).indexes,[3])
})

test('both sides of the index threshold agree with the original algorithm',()=>{
  for(const n of [0,1,7,8,9,256])for(const count of [0,1,255,256,257,1000]){
    const rows=fillers(count),expected=Array.from({length:n},(_,i)=>({name:'filler '+i}))
    compare(expected,rows)
  }
})

test('indexed RED agrees with a deterministic differential oracle across mixed selectors and row collisions',()=>{
  let seed=217
  const random=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n}
  for(let trial=0;trial<120;trial++){
    const rows=Array.from({length:260+random(60)},()=>({name:'N.'+random(400),method:'N.'+random(400)}))
    const expected=Array.from({length:8+random(40)},()=>({name:'N.'+random(450),...(random(3)===0?{caseCount:1+random(4)}:{})}))
    compare(expected,rows)
  }
})

test('compiled test-path matcher preserves exact original classification for aliases, boundaries and root projects',()=>{
  const paths=['App/a.cs','App/Other/x.cs','AppPlus/a.cs','App/a.json','app/a.txt','Src/Tests/a.txt','Src/TEST/x.txt','Src/contest/readme','Root.csproj','ROOT.CSPROJ','a.cs','x.txt','Sources/Ünit/A.cs','sources/ünit/file.json','Sources/ÜnitExtra/A.cs','a/b/c.cs','a/bb/c.cs','a/b/c/D.txt','a/b','a/b/','a//b','./App/a.cs','back\\slash/x.txt','dir.with.dot/a.txt','/absolute/a.cs']
  for(const projects of [[],['App/App.csproj'],['App/Other/Thing.csproj','a/b/Case.csproj'],['Root.csproj'],['Root.csproj','Sources/Ünit/X.csproj'],['back\\slash/Unit.csproj'],['dir.with.dot/X.csproj','/absolute/X.csproj']]){
    const matcher=createTestPathMatcher(projects)
    for(const path of paths){const expected=linearTestPath(path,projects);assert.equal(matcher(path),expected,JSON.stringify([path,projects]));assert.equal(isTestPath(path,projects),expected)}
  }
})

test('compiled matcher agrees for 38,000 paths and changes are visible in a new inventory pass',()=>{
  const paths=Array.from({length:38000},(_,i)=>'src/area'+(i%400)+'/feature'+(i%7)+'/file'+i+(i%9===0?'.props':'.cs'))
  const projects=Array.from({length:48},(_,i)=>'src/area'+(i*5)+'/Fixture.csproj')
  const matcher=createTestPathMatcher(projects)
  assert.deepEqual(paths.filter(matcher),paths.filter(p=>linearTestPath(p,projects)))
  const changed=[...projects,'src/area399/Fixture.csproj'],fresh=createTestPathMatcher(changed)
  assert.equal(matcher('src/area399/a.cs'),false);assert.equal(fresh('src/area399/a.cs'),true)
})
