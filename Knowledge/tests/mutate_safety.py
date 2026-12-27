"""Focused safety mutants, using existing public behavior tests in an isolated source copy."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT=Path(__file__).resolve().parents[1]
PRIMARY='test_automatic_learning.PrimaryTests.'
USER='test_automatic_learning.UserLearningTests.'
MUTANTS=[
    ('wrong approval accepted','store_plans.py',"require(approval == pid, 'exact-approval-required')","require(True, 'exact-approval-required')",
     'test_core.CoreTests.test_wrong_approval_never_applies'),
    ('primary hash ignored','learning.py',"entry is not None and entry.get('hash') in row['hashes']","entry is not None",PRIMARY+'test_wrong_primary_hash_rejects_lesson'),
    ('source line ignored','learning.py',"0<line<=len(lines) and bool(e['description']) and lines[line-1].strip()==e['description']","bool(e['description'])",PRIMARY+'test_wrong_source_line_rejects_lesson'),
    ('retired rule returned','learning.py',"r['status']=='unbound'","r['status'] in ('unbound','retired')",USER+'test_retired_rule_is_not_delivered'),
    ('primary revision drift ignored','discovery.py',"require(discovery_source.primary_current(root,snap),'source-changed-during-scan-restart')","require(True,'source-changed-during-scan-restart')",PRIMARY+'test_primary_drift_before_completion_does_not_publish_candidates'),
    ('reviewed candidate lost after unrelated commit','discovery_reconciliation.py',"    if snap.get('primary_ref'):\n        from .learning import reviewed_proof","    if False:\n        from .learning import reviewed_proof",PRIMARY+'test_reviewed_lesson_survives_unrelated_primary_commit'),
]


def run(source,*tests):
    env={**os.environ,'PYTHONPATH':str(source),'PYTHONDONTWRITEBYTECODE':'1','PYTHONUTF8':'1'}
    code="import knowledge, pathlib, sys, unittest; assert pathlib.Path(knowledge.__file__).resolve().is_relative_to(pathlib.Path(sys.argv[1]).resolve()); unittest.main(module=None,argv=['unittest','-v',*sys.argv[2:]])"
    return subprocess.run([sys.executable,'-B','-c',code,str(source),*tests],cwd=ROOT/'tests',env=env,
                          text=True,capture_output=True,timeout=120)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        source=Path(tmp)/'src'
        shutil.copytree(ROOT/'src',source,ignore=shutil.ignore_patterns('__pycache__','*.pyc'))
        tests=tuple(dict.fromkeys(m[-1] for m in MUTANTS))
        baseline=run(source,*tests)
        if baseline.returncode or f'Ran {len(tests)} tests' not in baseline.stderr:
            raise RuntimeError('unmodified baseline failed:\n'+baseline.stdout+baseline.stderr)
        for name,file,before,after,test in MUTANTS:
            path=source/'knowledge/core'/file;original=path.read_text(encoding='utf-8')
            if original.count(before)!=1:raise RuntimeError('mutation anchor missing or ambiguous: '+name)
            try:
                path.write_text(original.replace(before,after),encoding='utf-8')
                result=run(source,test)
            finally:path.write_text(original,encoding='utf-8')
            # A killed mutant must fail its single selected assertion, never fail to import or start.
            if result.returncode!=1 or 'Ran 1 test' not in result.stderr or 'FAILED (failures=1)' not in result.stderr or 'FAIL: '+test.rsplit('.',1)[-1] not in result.stderr:
                raise RuntimeError('mutation not killed by the expected assertion: '+name+'\n'+result.stdout+result.stderr)
            print('KILLED '+name,flush=True)
        print(f'{len(MUTANTS)}/{len(MUTANTS)} mutants killed')


if __name__=='__main__':main()
