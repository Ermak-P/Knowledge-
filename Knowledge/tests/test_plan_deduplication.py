"""Synthetic exact-plan identity and preserved receipt regressions."""
from copy import deepcopy
import tempfile
from pathlib import Path
import unittest
from knowledge.core import lifecycle as life, plan_deduplication as dedup
from knowledge.core.util import KnowledgeError
from fixtures import addition,initialized,approve,legacy_addition
from unittest.mock import patch
import json


def batch(name,statement='Synthetic exact statement.'):
    value=addition(name,statement)
    value['operations'][1]['payload']['source']=name+'.cs'
    return value

class Deduplication(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.store=initialized(Path(self.temp.name))
    def test_identical_different_ids_merge_and_preserve_evidence(self):
        value=batch('a');first=self.store.submit(value);retry=self.store.submit(value)
        self.assertEqual(retry['result'],'duplicate');self.assertEqual(retry['candidate'],first['candidate'])
        self.assertEqual(len(self.store.status()['queue']),1)
        self.store.submit(batch('b'))
        before=self.store.export()['records'];plan=self.store.prepare()
        self.assertTrue(plan['ok'],plan['blocked']);self.assertEqual(before,self.store.export()['records'])
        self.store.apply(plan['fingerprint'],plan['fingerprint']);self.store.acknowledge(plan['fingerprint'])
        result=self.store.export()['records'];self.assertEqual(len(result['claims']),1);self.assertEqual(len(result['evidence']),2)
        self.assertEqual(len(result['claims'][0]['evidence']),2)
        self.store.apply(plan['fingerprint'],plan['fingerprint']);self.assertEqual(result,self.store.export()['records'])
    def test_canonical_additional_evidence_updates_same_id(self):
        self.store.submit(batch('a'));approve(self.store)
        self.store.submit(batch('b'));plan=self.store.prepare();self.assertTrue(plan['ok'],plan['blocked'])
        self.store.apply(plan['fingerprint'],plan['fingerprint']);self.store.acknowledge(plan['fingerprint'])
        result=self.store.export()['records'];self.assertEqual([c['id'] for c in result['claims']],['a']);self.assertEqual(len(result['claims'][0]['evidence']),2)

    def test_metadata_conflict_stays_blocked(self):
        self.store.submit(batch('a'));value=batch('b');next(o for o in value['operations'] if o['kind']=='claims')['payload']['provenance']['actor']='different-author'
        self.store.submit(value);plan=self.store.prepare();self.assertFalse(plan['ok']);self.assertEqual(plan['blocked'][0]['code'],'duplicate-conflict')
        with self.assertRaisesRegex(KnowledgeError,'blocked-plan'):self.store.apply(plan['fingerprint'],plan['fingerprint'])

    def test_case_negation_numbers_and_whitespace_are_distinct(self):
        statements=('Config Key = True.','Config key = True.','Flag is set.','Flag is not set.',
                    'Limit=1.','Limit=2.','Value="a b".','Value="a  b".')
        for i,statement in enumerate(statements):self.store.submit(batch('s'+str(i),statement))
        plan=self.store.prepare();self.assertTrue(plan['ok'],plan['blocked'])
        self.store.apply(plan['fingerprint'],plan['fingerprint'])
        self.store.acknowledge(plan['fingerprint'])
        claims=self.store.export()['records']['claims']
        self.assertEqual({c['id']:c['statement'] for c in claims},{'s'+str(i):v for i,v in enumerate(statements)})

    def test_changed_plan_requires_new_approval(self):
        self.store.submit(batch('a'));old=self.store.prepare();self.store.submit(batch('b'));new=self.store.prepare()
        self.assertNotEqual(old['fingerprint'],new['fingerprint'])
        with self.assertRaisesRegex(KnowledgeError,'stale-plan'):self.store.apply(old['fingerprint'],old['fingerprint'])
        from knowledge.core import plan_storage
        before=self.store.status()['queue']
        retention=plan_storage.preview(self.temp.name,keep_recent=0,older_than_days=0)
        self.assertEqual([row['fingerprint'] for row in retention['preview']['obsolete']],[old['fingerprint']])
        cleaned=plan_storage.clean(self.temp.name,retention['preview'],retention['fingerprint'])
        self.assertEqual(cleaned['removed'],1)
        self.assertEqual(self.store.status()['queue'],before)
        self.assertEqual([p['fingerprint'] for p in self.store.status()['plans']],[new['fingerprint']])
        self.store.apply(new['fingerprint'],new['fingerprint'])
        self.assertTrue(self.store.export()['records']['claims'])

    def test_identical_evidence_collapses_references(self):
        a=batch('a');b=batch('b')
        next(o for o in b['operations'] if o['kind']=='evidence')['payload']['source']='a.cs'
        self.store.submit(a);self.store.submit(b);plan=self.store.prepare();self.assertTrue(plan['ok'])
        self.store.apply(plan['fingerprint'],plan['fingerprint']);self.store.acknowledge(plan['fingerprint'])
        data=self.store.export()['records'];self.assertEqual(len(data['evidence']),1);self.assertEqual(len(data['claims'][0]['evidence']),1)

    def test_bounded_duplicate_diagnostics_stable_pages(self):
        from knowledge.core.diagnostic_pages import page
        for i in range(5):self.store.submit(batch('n'+str(i)))
        counts,groups=self.store.duplicate_diagnostics();self.assertEqual(counts['duplicate_groups'],1)
        _,members=self.store.duplicate_diagnostics(groups[0]['group']);self.assertEqual(len(members),5)
        answer=page(groups,{'ok':True},0,2,2048);self.assertLessEqual(len(json.dumps(answer).encode()),2048)
        self.assertTrue(answer['truncated']);self.assertEqual(answer,page(groups,{'ok':True},0,2,2048))
        rows=[{'dependents':['x'*100]*20}, {'id':'next'}]
        answer=page(rows,{'ok':True},0,1,1024)
        self.assertTrue(answer['truncated']);self.assertEqual(answer['next_cursor'],1)
        self.assertEqual(page(rows,{'ok':True},1,1,1024)['rows'],[{'id':'next'}])

    def test_repeated_input_evidence_refs_have_stable_candidate_identity(self):
        value=batch('a');other=json.loads(json.dumps(value))
        next(op for op in other['operations'] if op['kind']=='claims')['payload']['evidence']*=3
        first=self.store.submit(value);second=self.store.submit(other)
        self.assertEqual(first['candidate'],second['candidate']);self.assertEqual(second['result'],'duplicate')

    def test_verification_date_never_promoted_when_merging_canonical(self):
        self.store.submit(batch('a'));approve(self.store)
        value=batch('b');next(op for op in value['operations'] if op['kind']=='claims')['payload']['last_verified']='2026-11-25'
        self.store.submit(value);plan=self.store.prepare();self.assertTrue(plan['ok'],plan['blocked'])
        self.store.apply(plan['fingerprint'],plan['fingerprint']);self.assertEqual(self.store.lookup('claims','a')['record']['last_verified'],'2026-11-14')

    def test_schema_integrity_rechecked_after_transaction(self):
        import knowledge.core.record_schema as module
        from shutil import copytree
        with tempfile.TemporaryDirectory() as temp:
            schemas=Path(temp)/'schemas';copytree(module.SCHEMAS,schemas)
            self.store.submit(batch('a'))
            with patch.object(module,'SCHEMAS',schemas):
                self.assertTrue(self.store.prepare()['ok'])
                path=schemas/'claim.schema.json';original=json.loads(path.read_text())
                for required in (original['required']+['synthetic_missing'], original['required'][:-1]):
                    with self.subTest(required=required):
                        path.write_text(json.dumps({**original,'required':required}))
                        with self.assertRaisesRegex(KnowledgeError,'invalid-dataset'):
                            module.validate_records(module.empty())
                        with self.assertRaisesRegex(KnowledgeError,'invalid-dataset'):
                            self.store.prepare()
                path.write_text(json.dumps(original))
                self.assertTrue(self.store.prepare()['ok'])

    def test_dependent_references_remapped_with_all_proofs(self):
        self.store.submit(batch('a'));self.store.submit(batch('b'));dependent=batch('dependent','A separate dependent fact.')
        next(o for o in dependent['operations'] if o['kind']=='claims')['payload']['depends_on']=['b']
        relationship=dict(id='edge',type='depends_on',**{'from':'dependent','to':'b'},provenance={'actor':'synthetic-test','method':'fixture'})
        dependent['operations'].append(life.op('add','relationships','edge',0,relationship));self.store.submit(dependent)
        plan=self.store.prepare();self.assertTrue(plan['ok'],plan['blocked']);self.store.apply(plan['fingerprint'],plan['fingerprint'])
        records=self.store.export()['records'];survivor=next(c['id'] for c in records['claims'] if c['id']!='dependent')
        self.assertEqual(next(c for c in records['claims'] if c['id']=='dependent')['depends_on'],[survivor])
        self.assertEqual(records['relationships'][0]['to'],survivor)

    def test_confidence_and_trust_conflicts_are_blocked(self):
        for field,value in [('status','INFERRED'),('type','architecture')]:
            with self.subTest(field=field), tempfile.TemporaryDirectory() as tmp:
                store=initialized(Path(tmp));a=batch('a');b=batch('b')
                claim=next(o for o in b['operations'] if o['kind']=='claims')['payload'];claim[field]=value
                if field=='status':claim['last_verified']=None
                store.submit(a);store.submit(b)
                plan=store.prepare();self.assertFalse(plan['ok'],plan)
                self.assertTrue(any(row['code']=='duplicate-conflict' for row in plan['blocked']))
                with self.assertRaisesRegex(KnowledgeError,'blocked-plan'):
                    store.apply(plan['fingerprint'],plan['fingerprint'])
                self.assertFalse(store.export()['records']['claims'])

    def test_identity_collision_is_diagnosed_and_never_applied(self):
        self.store.submit(batch('same','Fact one.'));self.store.submit(batch('same','Fact two.'))
        plan=self.store.prepare();self.assertFalse(plan['ok'])
        self.assertTrue(any(g['classification']=='identity-collision' for g in plan['deduplication']['groups']))
        self.assertFalse(self.store.export()['records']['claims'])


class ReconciliationProjectionTests(unittest.TestCase):
    def test_legacy_conversion_and_merge_do_not_mutate_input(self):
        current={'claims':[],'evidence':[],'relationships':[]}
        for duplicate in (False,True):
            with self.subTest(duplicate=duplicate):
                pending={'legacy':legacy_addition('a','First fact.'),
                         'modern':addition('b','First fact.' if duplicate else 'Second fact.')}
                original=deepcopy(pending)
                resolved,report,blocked=dedup.reconcile(current,pending,{})
                self.assertEqual(blocked,[])
                self.assertEqual(pending,original)
                self.assertEqual(report['counts']['duplicate_groups'],int(duplicate))
                self.assertEqual(report['counts']['resulting_claim_adds'],1 if duplicate else 2)
                if not duplicate:
                    self.assertEqual(resolved['legacy']['version'],2)
                    self.assertEqual(resolved['legacy']['operations'],dedup.operations(original['legacy']))
                    self.assertEqual(resolved['modern'],original['modern'])
                else:
                    claims=[o['payload'] for item in resolved.values() if item
                            for o in item['operations'] if o['kind']=='claims']
                    self.assertEqual([c['statement'] for c in claims],['First fact.'])

    def test_duplicate_evidence_alone_rewrites_claim_reference(self):
        current=legacy_addition('a')['records']
        proof=current['evidence'][0]
        alias=dict(proof,id='evidence.alias')
        claim=dict(current['claims'][0],evidence=[proof['id'],alias['id']])
        value=life.batch([life.op('add','evidence',alias['id'],0,alias),
                          life.op('update','claims',claim['id'],1,claim)],'Duplicate proof')
        pending={'candidate':value}
        original=deepcopy((current,pending))
        resolved,report,blocked=dedup.reconcile(current,pending,{'a':{'revision':1,'lifecycle':'active'}})
        self.assertEqual(blocked,[])
        self.assertEqual((current,pending),original)
        self.assertEqual(report['evidence_aliases'],{alias['id']:proof['id']})
        self.assertEqual(report['counts']['duplicate_groups'],0)
        self.assertEqual(report['counts']['resulting_evidence_operations'],0)
        self.assertEqual(resolved['candidate']['operations'],
                         [life.op('update','claims',claim['id'],1,current['claims'][0])])
