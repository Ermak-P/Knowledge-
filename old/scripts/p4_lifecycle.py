"""Actual checksum-pinned accepted P3 -> P4 -> same-root restored P3 code/data."""
import hashlib,json,os,subprocess,sys,tempfile,zipfile
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
OLD=ROOT/'reports/P3/runs/c72e6b4fcb41419cb5ff40a61a506466/distribution/knowledge-harness-0.3.0rc1.zip'
def main():
 assert hashlib.sha256(OLD.read_bytes()).hexdigest()=='cf108d6ba7b49b42c8a81831abd9f72cdc999552cbd500cbef07ada9b0349338'
 with_marker=len(sys.argv)<4 or sys.argv[3]!='no-marker'
 pending=len(sys.argv)>3 and sys.argv[3]=='pending-marker'
 kit=Path(sys.argv[1]).absolute();out=Path(sys.argv[2]).absolute();out.mkdir(parents=True,exist_ok=True)
 with tempfile.TemporaryDirectory(prefix='p4-lifecycle-') as tmp:
  base=Path(tmp);prior=base/'prior';prior.mkdir()
  with zipfile.ZipFile(OLD) as z:z.extractall(prior)
  old=next(prior.rglob('install.py'));env=base/'runtime';py=env/('Scripts/python.exe' if os.name=='nt' else 'bin/python')
  def call(label,args,expected=0):
   p=subprocess.run([str(x) for x in args],cwd=base,stdout=subprocess.PIPE,stderr=subprocess.STDOUT);(out/(label+'.log')).write_bytes(p.stdout);assert p.returncode==expected,(label,p.stdout[-2000:]);return p.stdout
  call('accepted-install',[sys.executable,old,'install','--env',env]);call('dependencies',[py,'-m','pip','install','-r',ROOT/'requirements-dev.lock'])
  root=base/'project';root.mkdir();snapshot=base/'logical.json';backup=base/'backup.zip'
  script=base/'state.py';script.write_text('''import sys,json
from pathlib import Path
sys.path.insert(0,TESTS)
from p3_state_fixtures import rich,logical
from knowledge import maintenance as m
import knowledge,harness
root=Path(ROOT);snap=Path(SNAPSHOT);backup=Path(BACKUP)
current=sys.argv[1]=='0.5.0rc1'
if current:
 from knowledge.project import Project
 from knowledge.runtime_migration import migrate
 from knowledge.util import KnowledgeError
 # The prior subprocess has exited. Migration is an explicit offline
 # operation, not an automatic side effect of opening a journal.
 project=Project(root)
 try:
  project.runtime.check_legacy()
 except KnowledgeError as error:
  assert error.code=='legacy-runtime-layout',error
 else:
  raise AssertionError('expected the genuine predecessor runtime layout')
 relocation=migrate(root,offline=True)
 assert relocation['ok'] and relocation['state']=='migrated',relocation
 assert relocation['maintenance_recovery_required']==PENDING,relocation
 assert migrate(root,offline=True)['state']=='already-migrated'
 marker_path=project.runtime.maintenance/'product-state.json'
else:
 marker_path=root/'.maintenance/product-state.json'
if sys.argv[1]!='seed' and m.status(root)['active']:
 m.recover(root)
 assert json.loads(marker_path.read_text())['product']=='0.3.0rc1'
if sys.argv[1]=='seed':
 assert knowledge.__version__==harness.__version__=='0.3.0rc1'
 rich(root);snap.write_text(json.dumps(logical(root)))
 if WITH_MARKER:
  p=m.preview(root,'upgrade',root.parent/'old-upgrade.zip');m.apply(root,p['preview'],p['fingerprint'])
 marker=(marker_path.read_bytes() if marker_path.exists() else b'');(root.parent/'prior-marker.bin').write_bytes(marker)
 p=m.preview(root,'backup',backup);m.apply(root,p['preview'],p['fingerprint'])
 if PENDING:
  import os
  p=m.preview(root,'upgrade',root.parent/'old-pending-upgrade.zip')
  m.fault=lambda phase:os._exit(73) if phase=='maintenance-prepared' else None
  m.apply(root,p['preview'],p['fingerprint'])
else:
 assert logical(root)==json.loads(snap.read_text())
 assert knowledge.__version__==harness.__version__==sys.argv[1]
 if sys.argv[1]=='0.5.0rc1':
  from knowledge.store import Store
  if not PENDING:assert (marker_path.read_bytes() if marker_path.exists() else b'')==(root.parent/'prior-marker.bin').read_bytes()
  p=m.preview(root,'backup',root.parent/'p4-backup.zip');m.apply(root,p['preview'],p['fingerprint'])
  p=m.preview(root,'upgrade',root.parent/'p4-upgrade.zip');m.apply(root,p['preview'],p['fingerprint'])
  assert json.loads(marker_path.read_text())['product']=='0.5.0rc1'
  Store(root).recover();(root/'user.txt').write_text('KEEP')
  p=m.preview(root,'restore',archive=backup,recovery=root.parent/'replaced');m.apply(root,p['preview'],p['fingerprint'])
  assert logical(root)==json.loads(snap.read_text())
 else:
  assert (root/'user.txt').read_text()=='KEEP'
  assert (marker_path.read_bytes() if marker_path.exists() else b'')==(root.parent/'prior-marker.bin').read_bytes()
print('PASS '+sys.argv[1])
'''.replace('TESTS',repr(str(ROOT/'tests'))).replace('ROOT',repr(str(root))).replace('SNAPSHOT',repr(str(snapshot))).replace('BACKUP',repr(str(backup))).replace('WITH_MARKER',repr(with_marker)).replace('PENDING',repr(pending)))
  call('seed',[py,'-I','-X','utf8',script,'seed'],expected=73 if pending else 0);call('p4-upgrade',[sys.executable,kit/'install.py','install','--env',env]);call('preserve-restore',[py,'-I','-X','utf8',script,'0.5.0rc1'])
  call('remove-p4',[sys.executable,kit/'install.py','uninstall','--env',env])
  # This disposable, quiescent same-root rollback must restore the predecessor's
  # runtime paths as well as its package. Preserve the complete new infrastructure
  # outside the workspace; never delete or overwrite a live state file.
  runtime=root/'.knowledge';retained=base/'p4-runtime-infrastructure';retained.mkdir()
  assert not (runtime/'maintenance/active.json').exists()
  assert not (root/'.maintenance').exists()
  if (runtime/'maintenance').exists():(runtime/'maintenance').rename(root/'.maintenance')
  for name in ('locks','tmp'):
   if (runtime/name).exists():(runtime/name).rename(retained/name)
  (env/'knowledge-release-install.json').rename(base/'retained-p4-marker.json')
  call('rollback-install',[sys.executable,old,'install','--env',env,'--adopt']);call('rollback-state',[py,'-I','-X','utf8',script,'0.3.0rc1'])
 (out/'result.json').write_text(json.dumps({'status':'PASS','accepted_archive_sha256':hashlib.sha256(OLD.read_bytes()).hexdigest(),'same_root':True,'explicit_offline_runtime_migration':True,'predecessor_runtime_layout_restored':True,'prior_completed_maintenance':with_marker})+'\n')
if __name__=='__main__':main()
