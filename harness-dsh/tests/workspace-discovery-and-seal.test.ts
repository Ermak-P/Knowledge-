import assert from 'node:assert/strict'
import {test} from 'node:test'
import {resolve} from 'node:path'
import {workspaceDiscoveryIssue} from '../src/discovery-scope.ts'
import {sealInventory} from '../src/seal-inventory.ts'
import {proposeSolutionRegistration,solutionRegistrationIssue} from '../src/shared-solution.ts'
test('managed discovery stays in workspace and glob cannot traverse parents',()=>{
 const root=resolve('workspace'),validate=p=>{if(p.includes('.git'))throw Error('protected')}
 assert.equal(workspaceDiscoveryIssue(root,root,'grep',{path:'.',pattern:'abc'},validate),null)
 assert.equal(workspaceDiscoveryIssue(root,root,'read',{file_path:'App.cs'},validate),null)
 assert.ok(workspaceDiscoveryIssue(root,root,'grep',{path:'../outside'},validate))
 assert.ok(workspaceDiscoveryIssue(root,root,'glob',{pattern:'../**/*.cs'},validate))
 assert.ok(workspaceDiscoveryIssue(root,root,'read',{file_path:'.git/config'},validate))
})
test('second independent seal reuses path encoding only on exact fresh membership',()=>{
 const old=sealInventory(new Map([['B','H'],['A','?']]))
 assert.deepEqual(old.paths,['A','B'])
 const same=sealInventory(new Map([['A','?'],['B','H']]),old)
 assert.equal(same.reused,true);assert.equal(same.paths,old.paths)
 assert.equal(sealInventory(new Map([['A','H'],['B','H']]),old).reused,false)
 assert.equal(sealInventory(new Map([['C','?'],['B','H']]),old).reused,false)
})
