import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {resolve} from 'node:path'
import {workspaceDiscoveryIssue} from '../../src/core/workspace/discovery-scope.ts'
import {sealInventory,createIndexSeal} from '../../src/core/workspace/seal-inventory.ts'
import {proposeSolutionRegistration,solutionRegistrationIssue} from '../../src/dotnet/discovery/shared-solution.ts'
test('managed discovery stays in workspace and glob cannot traverse parents',()=>{
 const root=resolve('workspace'),validate=p=>{if(p.includes('.git'))throw Error('protected')}
 assert.equal(workspaceDiscoveryIssue(root,root,'grep',{path:'.',pattern:'abc'},validate),null)
 assert.equal(workspaceDiscoveryIssue(root,root,'read',{file_path:'App.cs'},validate),null)
 assert.ok(workspaceDiscoveryIssue(root,root,'grep',{path:'../outside'},validate))
 assert.ok(workspaceDiscoveryIssue(root,root,'glob',{pattern:'../**/*.cs'},validate))
 assert.ok(workspaceDiscoveryIssue(root,root,'read',{file_path:'.git/config'},validate))
 assert.equal(workspaceDiscoveryIssue(root,root,'lsp',{file_path:'App.cs'},validate),null)
 for(const args of [{},{file_path:'.'},{file_path:'../outside.cs'},{file_path:'.git/config'}])assert.ok(workspaceDiscoveryIssue(root,root,'lsp',args,validate))
})
test('second independent seal reuses path encoding only on exact fresh membership',()=>{
 const old=sealInventory(new Map([['B','H'],['A','?']]))
 assert.deepEqual(old.paths,['A','B'])
 const same=sealInventory(new Map([['A','?'],['B','H']]),old)
 assert.equal(same.reused,true);assert.deepEqual(same.paths,['A','B']);assert.equal(same.membership,old.membership)
 const statusChanged=sealInventory(new Map([['A','H'],['B','H']]),old)
 assert.equal(statusChanged.reused,false);assert.deepEqual(statusChanged.paths,['A','B']);assert.equal(statusChanged.membership,'HH')
 const pathChanged=sealInventory(new Map([['C','?'],['B','H']]),old)
 assert.equal(pathChanged.reused,false);assert.deepEqual(pathChanged.paths,['B','C']);assert.equal(pathChanged.membership,'H?')
 assert.deepEqual(old.paths,['A','B']);assert.equal(old.membership,'?H')
})

test('production solution registration resolves conflicting sibling configurations only by verified matching project shape',()=>{
 const a='{11111111-1111-1111-1111-111111111111}',b='{22222222-2222-2222-2222-222222222222}',type='{9A19103F-16F7-4668-BE54-9A1E7A4F7556}'
 const sln=['Microsoft Visual Studio Solution File, Format Version 12.00','Project("'+type+'") = "Exe", "Tools\\Exe\\Exe.csproj", "'+a+'"','EndProject','Project("'+type+'") = "Lib", "Tools\\Lib\\Lib.csproj", "'+b+'"','EndProject','Global','\tGlobalSection(SolutionConfigurationPlatforms) = preSolution','\t\tDebug|Any CPU = Debug|Any CPU','\tEndGlobalSection','\tGlobalSection(ProjectConfigurationPlatforms) = postSolution','\t\t'+a+'.Debug|Any CPU.ActiveCfg = Debug|Any CPU','\t\t'+a+'.Debug|Any CPU.Build.0 = Debug|Any CPU','\t\t'+b+'.Debug|Any CPU.ActiveCfg = Debug|x64','\t\t'+b+'.Debug|Any CPU.Build.0 = Debug|x64','\tEndGlobalSection','EndGlobal',''].join('\r\n')
 const xml=type=>'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>'+type+'</OutputType><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>'
 const path='Src/Tools/New/New.csproj',guid=()=> '33333333-3333-3333-3333-333333333333'
 assert.equal(proposeSolutionRegistration('Src/App.sln',sln,path,xml('Exe'),guid),null)
 const next=proposeSolutionRegistration('Src/App.sln',sln,path,xml('Exe'),guid,[],p=>xml(p.includes('/Exe/')?'Exe':'Library'))
 assert.ok(next)
 assert.equal(solutionRegistrationIssue('Src/App.sln',sln,next,[path]),null)
 assert.equal(proposeSolutionRegistration('Src/App.sln',sln,path,xml('Exe'),guid,[],()=>xml('Exe')),null)
})

test('batched Git index hashing is byte-for-byte identical including ordered Unicode paths',()=>{
  for(const size of [0,1,511,512,513,1537]){
    const entries=Array.from({length:size},(_,n)=>'H 100644 '+'a'.repeat(40)+' 0\tSrc/тест-🚀-'+n+'.cs')
    const old=createHash('sha256').update('dsh-git-index-v1\0'),next=createIndexSeal()
    for(const entry of entries){old.update(entry+'\0');next.append(entry)}
    assert.deepEqual(next.digest(),old.digest())
    if(size===0)assert.equal(next.batches(),0)
    else assert.ok(next.batches()>0&&next.batches()<=Math.ceil(size/512),'index hashing batch budget')
  }
  const digest=entries=>{const seal=createIndexSeal();for(const entry of entries)seal.append(entry);return seal.digest().toString('hex')}
  assert.notEqual(digest(['a','b']),digest(['b','a']))
  assert.notEqual(digest(['a','b']),digest(['a','c']))
})
