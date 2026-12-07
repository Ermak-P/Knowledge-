import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {execFileSync} from 'node:child_process'
import {createWorkspaceCheckTemp} from '../../src/dotnet/process/workspace-check-temp.ts'
function fixture(t,ignore){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-scratch-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root});mkdirSync(join(root,'App'))
  writeFileSync(join(root,'.gitignore'),ignore);writeFileSync(join(root,'App','App.csproj'),'<Project/>')
  execFileSync('git',['add','.'],{cwd:root})
  return root
}
test('workspace scratch is unique, ignored, and leaves Git-visible inputs unchanged',t=>{
  const root=fixture(t,'[Tt]est[Rr]esults/\nobj/\n')
  const status=()=>execFileSync('git',['status','--porcelain','--untracked-files=all'],{cwd:root,encoding:'utf8'})
  const before=status(),a=createWorkspaceCheckTemp(root,'App/App.csproj'),b=createWorkspaceCheckTemp(root,'App/App.csproj')
  assert.ok(a&&b);assert.notEqual(a,b);assert.equal(dirname(a),join(root,'App','TestResults'))
  writeFileSync(join(a,'armed'),'A');writeFileSync(join(a,'result.trx'),'test')
  assert.equal(status(),before)
})
test('workspace scratch uses ignored obj only if TestResults is not ignored',t=>{
  const root=fixture(t,'obj/\n');const path=createWorkspaceCheckTemp(root,'App/App.csproj')
  assert.equal(dirname(path),join(root,'App','obj'))
})
test('no ignore rule means no scratch directory is created',t=>{
  const root=fixture(t,'');assert.equal(createWorkspaceCheckTemp(root,'App/App.csproj'),null)
})
test('workspace scratch rejects symlink/junction parent and out-of-tree target',t=>{
  const root=fixture(t,'/App/TestResults/\n');const external=mkdtempSync(join(tmpdir(),'dsh-external-'))
  t.after(()=>rmSync(external,{recursive:true,force:true}))
  symlinkSync(external,join(root,'App','TestResults'),process.platform==='win32'?'junction':'dir')
  assert.equal(createWorkspaceCheckTemp(root,'App/App.csproj'),null)
  assert.throws(()=>createWorkspaceCheckTemp(root,'../Outside.csproj'),/outside workspace/)
})
