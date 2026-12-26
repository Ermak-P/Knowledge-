import hashlib
import unittest
from unittest.mock import patch
from knowledge.core import (engineering_records as er, engineering_intelligence as ei, feature_overlay as fo,
                            knowledge_evaluation as ke, manual_knowledge, confluence, context_profile as cp)
from knowledge.core.access import consumer_scope
from knowledge.core.util import KnowledgeError,canonical_json
from fixtures import git,approve
import test_k17_k21 as prior
from confluence_fixtures import document,proposal

# Reuse only the project/graph fixture, not inherited test methods.
class RemainingFixture(unittest.TestCase):
    setUp=prior.EngineeringFixture.setUp
    commit=prior.EngineeringFixture.commit
    symbol_id=staticmethod(prior.EngineeringFixture.symbol_id)
    analyzer_result=prior.EngineeringFixture.analyzer_result
    build=prior.EngineeringFixture.build
    endpoint=prior.EngineeringFixture.endpoint
    link=prior.EngineeringFixture.link
    decision=prior.EngineeringFixture.decision

    def term(self,identifier='license',aliases=None,source=None,targets=None,status='active',expected=0):
        return er.manage(self.store,{'action':'term','id':identifier,'expected_revision':expected,
            'data':{'canonical':'LicenseType' if identifier=='license' else 'LicenseKind','aliases':aliases or ['Тип лицензии'],
                    'definition':'Reviewed project vocabulary','source':source or {'kind':'user','reference':'Explicit reviewed vocabulary'},
                    'targets':targets or [],'status':status}})

    def test_k22_overlay_separate_layers_dirty_changes_revert(self):
        before=self.store.path.read_bytes()
        base=git(self.root,'rev-parse','HEAD').strip()
        git(self.root,'checkout','-b','feature')
        f=self.root/'Core/Source.cs';f.write_text('public class Feature {}\n')
        head=self.commit(primary=False)
        f.write_text('public class Staged {}\n');git(self.root,'add','Core/Source.cs')
        f.write_text('public class Dirty {}\n')
        (self.root/'New.cs').write_text('public class Added {}\n')
        (self.root/'secret.cs').write_text('public class Secret {}\n')
        r=fo.overlay(self.store,max_bytes=100000)
        self.assertEqual((r['primary_revision'],r['head_revision']),(base,head))
        x=next(x for x in r['changes'] if x['path']=='Core/Source.cs')
        self.assertEqual((x['feature_change'],x['staged_change'],x['working_change']),('M','M','M'))
        self.assertEqual(x['worktree']['lexical_type_hints'],['Dirty'])
        self.assertNotIn('secret.cs',canonical_json(r))
        self.assertTrue(any(x['path']=='New.cs' for x in r['changes']))
        f.write_text('public class ChangedAgain {}\n')
        r2=fo.overlay(self.store);self.assertNotEqual(r['fingerprint'],r2['fingerprint'])
        git(self.root,'reset','--hard',head);(self.root/'New.cs').unlink();(self.root/'secret.cs').unlink()
        git(self.root,'checkout','main')
        empty=fo.overlay(self.store)
        self.assertEqual(empty['changes'],[]);self.assertEqual(empty['head_revision'],base)
        self.assertEqual(before,self.store.path.read_bytes())
        # Primary moves independently while feature still points at its own commit.
        (self.root/'PrimaryOnly.cs').write_text('public class PrimaryOnly {}')
        self.commit(primary=True);git(self.root,'checkout','feature')
        diverged=fo.overlay(self.store,max_bytes=100000)
        primary_only=next(x for x in diverged['changes'] if x['path']=='PrimaryOnly.cs')
        self.assertEqual(primary_only['primary_since_fork'],'A')
        self.assertIsNone(primary_only['feature_change'])
        self.assertEqual(primary_only['head_vs_primary'],'D')
        self.assertEqual(diverged['merge_base'],base)

    def test_k23_role_and_verified_delta(self):
        # Actual primary source-backed claim from the fixture's manual init.
        def deliver(known):return cp.deliver(self.store,'Core Source',32000,10,False,(),True,'planning',known,False)
        first=deliver({});self.assertTrue(first['claims'],first)
        known=first['context_delivery']['fingerprints']
        again=deliver(known)
        self.assertTrue(again['context_delivery']['unchanged'],again)
        self.assertLess(len(again['claims']),len(first['claims']))
        # New source revision cannot inherit the old proof fingerprints.
        f=self.root/'Core/Source.cs';f.write_text('namespace Demo; public class ChangedCore {}')
        self.commit();manual_knowledge.run(self.store,initialize=False)
        third=deliver(known)
        self.assertFalse(third.get('context_delivery',{}).get('unchanged'))
        self.assertTrue(third.get('context_delivery',{}).get('not_returned') or third.get('claims'))
        with self.assertRaisesRegex(KnowledgeError,'invalid-context-role'):
            cp.deliver(self.store,'Core',10000,10,False,(),True,'invalid',None,False)

    def test_k24_dictionary_ambiguity_freshness_and_revision(self):
        self.term();r=ei.dictionary(self.store,'Тип лицензии')
        self.assertTrue(r['terms'][0]['current'])
        self.assertEqual(ei.expand_terms(self.store,'Проверить тип лицензии')[0]['canonical'],'LicenseType')
        self.term('other')
        self.assertTrue(ei.dictionary(self.store,'Тип лицензии')['ambiguous_aliases'])
        self.assertEqual(ei.expand_terms(self.store,'Тип лицензии'),[])
        self.term('other',status='retired',expected=1)
        self.assertEqual(len(ei.expand_terms(self.store,'Тип лицензии')),1)
        source=confluence.register(self.store,document())['source']
        quote='Synthetic checkout requires a shipping address.'
        self.term('documented',aliases=['Адрес доставки'],source={**source,'quote':quote})
        self.assertTrue(ei.dictionary(self.store,'Адрес доставки')['terms'][0]['current'])
        confluence.register(self.store,document(version=2,content='Changed shipping requirement.'))
        self.assertFalse(ei.dictionary(self.store,'Адрес доставки')['terms'][0]['current'])
        self.assertFalse(ei.expand_terms(self.store,'Адрес доставки'))
        with consumer_scope(),self.assertRaisesRegex(KnowledgeError,'knowledge-readonly'):self.term('denied')

    def test_k25_eval_thresholds_paired_results(self):
        expected=next(c['id'] for c in self.store.export()['records']['claims'] if 'Core/Source.cs' in c['statement'] or 'Core' in c['statement'])
        revision=git(self.root,'rev-parse','HEAD').strip()
        cases=[{'id':'case','task':'Core Source','expected':[expected]}]
        report=ke.measure(self.store,{'cases':cases,'repeats':2,'paired_runs':[{'id':'case','model':'fixture','revision':revision,
            'with_knowledge':{'success':True,'tokens':60,'elapsed_ms':80},'without_knowledge':{'success':False,'tokens':100,'elapsed_ms':100}}]})
        self.assertEqual(report['metrics']['recall_at_5'],1)
        self.assertEqual(report['metrics']['unsafe_current_count'],0)
        self.assertAlmostEqual(report['paired_comparison']['token_reduction_fraction'],.4)
        self.assertTrue(report['gates']['recall_at_10'])
        self.assertEqual(set(report['gates']),set(ke.THRESHOLDS)|{'required_claims_present'})

    def test_k26_map_static_proof_and_scope(self):
        self.build()
        r=ei.architecture(self.store,max_bytes=100000)
        self.assertEqual(r['project_count'],4);self.assertFalse(r['runtime_verified'])
        self.assertTrue(any(x['kind']=='calls' and x['from']=='App/App.csproj' and x['to']=='Core/Core.csproj' for x in r['relationships']))
        self.assertTrue(all(x['evidence'][0]['content_hash'].startswith('sha256:') for x in r['relationships']))
        self.assertTrue(r['components'])

    def test_k27_runtime_observations_scoped_and_immutable(self):
        self.build()
        endpoint=self.endpoint('Core','Work')
        data={'revision':endpoint['revision'],'environment':'test','window_start':'2026-12-25T10:00:00Z','window_end':'2026-12-25T11:00:00Z',
              'source_system':'Grafana','query_reference':'dashboard/request-latency','artifact_hash':hashlib.sha256(b'fixture').hexdigest(),
              'measurements':[{'metric':'request_latency','aggregation':'p95','value':53.1,'unit':'ms','sample_count':100}],
              'targets':[endpoint]}
        request={'action':'runtime','id':'monitoring-1','expected_revision':0,'data':data}
        er.manage(self.store,request)
        artifact=self.base/'monitoring.json';artifact.write_text(canonical_json({k:v for k,v in data.items() if k!='artifact_hash'}),encoding='utf8')
        imported=ei.import_runtime(self.store,artifact)
        self.assertEqual(imported['record']['data']['artifact_hash'],hashlib.sha256(artifact.read_bytes()).hexdigest())
        self.assertEqual(ei.import_runtime(self.store,artifact)['state'],'EXISTING')
        rows=ei.runtime(self.store,'latency')['observations']
        self.assertEqual(len(rows),2);self.assertTrue(rows[0]['same_primary_revision']);self.assertFalse(rows[0]['independently_verified']);self.assertFalse(rows[0]['causation_proven'])
        with self.assertRaises(KnowledgeError):er.manage(self.store,{**request,'expected_revision':1})
        with consumer_scope(),self.assertRaisesRegex(KnowledgeError,'knowledge-readonly'):er.manage(self.store,{**request,'id':'denied'})
        (self.root/'Core/Source.cs').write_text('public class NewCore {}')
        self.commit();manual_knowledge.run(self.store,initialize=False)
        self.assertFalse(ei.runtime(self.store)['observations'][0]['same_primary_revision'])

    def test_k28_gap_inventory_and_review_resolution(self):
        self.build();source=confluence.register(self.store,document())['source'];quote='Synthetic checkout requires a shipping address.'
        self.store.submit(proposal(self.store,source,quote=quote));approve(self.store)
        gaps=ei.gaps(self.store,max_bytes=100000)['gaps']
        self.assertTrue(any(x['kind']=='implementation' and x['id']=='cf.claim' for x in gaps))
        self.assertTrue(any(x['kind']=='tests' and x['id']=='cf.claim' for x in gaps))
        claim={'kind':'claim','id':'cf.claim','revision':1}
        self.link('impl',self.endpoint('Core','Work'),claim,'implements')
        self.link('test',claim,self.endpoint('Tests','Checks','test'),'verified_by')
        after=ei.gaps(self.store,max_bytes=100000)['gaps']
        self.assertFalse(any(x['id']=='cf.claim' and x['kind'] in ('implementation','tests') for x in after))
        confluence.register(self.store,document(version=2,content='Changed shipping requirement.'))
        changed=ei.gaps(self.store,max_bytes=100000)['gaps']
        self.assertTrue(any(x['kind']=='evidence' and x['id']=='impl' for x in changed))
        self.assertTrue(any(x['kind']=='requirements' and x['id']=='cf.claim' for x in changed))
