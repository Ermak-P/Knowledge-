"""CR evidence and constraints must be retrievable through the actual CLI."""
from pathlib import Path
import json,re,subprocess,sys,tempfile,unittest
from knowledge.core.cr_workflow import Workflow
from knowledge.core.store import Store
from cr_fixtures import project,decisions,ready

HERE=Path(__file__).parent


class UpdateCRReplay(unittest.TestCase):
    def test_missing_links_reused_inputs_and_russian(self):
        with tempfile.TemporaryDirectory() as tmp:
            from knowledge.core.util import KnowledgeError
            w=Workflow(tmp)
            with self.assertRaises(KnowledgeError):w.start(arguments='https://name:password@github.com/a/b/issues/1')
            s=w.start(language='ru');self.assertEqual(s['missing'],['cr','pr']);self.assertIn('CR',s['question'])
            s=w.start(session=s['session'],pr='https://github.com/synthetic/project/pull/8');self.assertEqual(s['missing'],['cr'])
            s=w.start(session=s['session'],cr='https://github.com/synthetic/project/issues/7');self.assertEqual(s['state'],'awaiting_sources');self.assertIsNone(s['question'])

    def test_two_domains_retrieve_reasons_and_critical_nonchanges_in_fresh_process(self):
        oracle=json.loads((HERE/'data/update-cr-oracle.json').read_text(encoding='utf-8'))
        for scenario,query in [('retry','Bound transient operation failures with independent transport retries and caller deadline'),('cache','Кэш справочника: ёмкость память интерфейс ILookup Find совместимость')]:
            with self.subTest(scenario=scenario),tempfile.TemporaryDirectory() as tmp:
                root,snapshot=project(tmp,scenario=scenario);workflow=Workflow(root)
                answers={'retry-limit':'max_attempts=4 fits the bounded transient operation budget.',
                         'transport-owner':'packet_attempts=2 remains an independent packet recovery policy; changing it would multiply work.',
                         'deadline':'caller_deadline_ms=120 preserves the public caller budget.',
                         'capacity':'cache_capacity=32 ограничивает расход памяти и сохраняет поведение при промахе.',
                         'contract':'Сохранена совместимость потребителей ILookup; не менять сигнатуру Find.'}
                s=ready(workflow,snapshot,decisions(snapshot,scenario),language='ru' if scenario=='cache' else 'en',answers=answers)
                p=workflow.prepare(s['session'],s['revision']);workflow.apply(s['session'],p['proposal']['plan'],p['revision'])
                # Run the real CLI through a redirected ANSI stream. Its UTF-8 protocol
                # must preserve the Russian query and context without a fake planner.
                entry="import sys;sys.stdout.reconfigure(encoding='cp1252');from knowledge.core.cli import main;raise SystemExit(main())"
                child=subprocess.run([sys.executable,'-I','-c',entry,'context','--root',str(root),'--task',query],timeout=60,
                                     capture_output=True,text=True,encoding='utf-8')
                self.assertEqual(child.returncode,0,child.stdout+child.stderr)
                result=json.loads(child.stdout);self.assertEqual(result,Store(root).context(query))
                statements='\n'.join(c['statement'] for c in result['claims']);expected=oracle[scenario]
                self.assertEqual(set(re.findall(r'\b([a-z_]{2,50})\s*=\s*([0-9]+)\b',statements)),
                                 {(key,str(value)) for key,value in expected['parameters'].items()})
                for field,pattern in (('preserve',r'Preserve / Сохранить: ([^.]+)'),('reasons',r'Reason / Причина: ([^.]+)')):
                    spans=re.findall(pattern,statements)
                    for term in expected[field]:
                        self.assertTrue(any(term in span for span in spans),term)
