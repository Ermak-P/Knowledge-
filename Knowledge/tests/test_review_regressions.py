"""Regression cases for the K13-K28 review. Compiler graphs here are synthetic."""
from copy import deepcopy
import unittest
from unittest.mock import patch

from fixtures import approve, git
from confluence_fixtures import document, proposal
import test_k22_k28 as prior
from knowledge.core import (
    context_profile as cp, engineering_analysis as ea, engineering_intelligence as ei,
    engineering_records as er, feature_overlay as fo, knowledge_evaluation as ke,
    semantic_index as sem, confluence, read_snapshot, manual_knowledge,
)
from knowledge.core.util import KnowledgeError, canonical_json


class ReviewRegressions(unittest.TestCase):
    setUp = prior.RemainingFixture.setUp
    commit = prior.RemainingFixture.commit
    symbol_id = staticmethod(prior.RemainingFixture.symbol_id)
    analyzer_result = prior.RemainingFixture.analyzer_result
    build = prior.RemainingFixture.build
    endpoint = prior.RemainingFixture.endpoint
    link = prior.RemainingFixture.link
    decision = prior.RemainingFixture.decision
    term = prior.RemainingFixture.term

    def requirement(self):
        self.build()
        source = confluence.register(self.store, document())['source']
        quote = 'Synthetic checkout requires a shipping address.'
        self.store.submit(proposal(self.store, source, quote=quote))
        approve(self.store)
        return {'kind': 'claim', 'id': 'cf.claim', 'revision': 1}

    def coverage(self, query='cf.claim', **options):
        return er.trace(self.store, query, max_bytes=100000, **options)['requirements_coverage'][0]

    def test_cr01_trace_coverage_independent_of_history_search_and_limit(self):
        claim = self.requirement()
        node = self.endpoint('Core', 'Work')
        test = self.endpoint('Tests', 'Checks', 'test')
        for i in range(6):
            self.link(f'aaa-{i}', claim, test, 'verified_by')
        self.link('zzz-impl', node, claim, 'implements')
        self.assertFalse(self.coverage()['review_required'])
        self.assertEqual(self.coverage('shipping address'), self.coverage())
        limited = self.coverage(max_items=1)
        self.assertEqual(limited, self.coverage())
        self.link('zzz-impl', node, claim, 'implements', expected=1, status='retired')
        self.assertTrue(self.coverage()['review_required'])
        self.assertEqual(self.coverage(include_history=True), self.coverage())
        retired = next(x for x in er.trace(self.store, include_history=True, max_bytes=100000)['links'] if x['id']=='zzz-impl')
        self.assertFalse(retired['current'])

    def lifecycle_graph(self, inherited):
        original = self.analyzer_result
        def analyze(root, analyzer, request, timeout):
            result, error = original(root, analyzer, request, timeout)
            nodes, edges = result['symbols'], result['edges']
            test_id = self.symbol_id('Tests', 'Checks')
            test = next((n for n in nodes if n['id']==test_id), None)
            if test is None:
                return result, error
            def add(name, doc, kind, is_lifecycle=False):
                n = deepcopy(test)
                ident = sem.identifier('Tests/Tests.csproj', 'net10.0', 'Debug', doc)
                n.update(id=ident, name=name, documentation_id=doc, signature=doc, kind=kind,
                         test={'framework':'NUnit', 'full_name':'Demo.Tests.'+name,
                               'attributes':['SetUpAttribute' if not inherited else 'OneTimeSetUpAttribute'],
                               'is_test':False, 'is_lifecycle':True} if is_lifecycle else None)
                nodes.append(n)
                return ident
            fixture = add('Fixture','T:Demo.Fixture','class')
            base = add('Base','T:Demo.Base','class') if inherited else fixture
            setup = add('Initialize','M:Demo.Base.Initialize','method',True)
            proof = {'path':'Tests/Source.cs','line':2,'column':1}
            edges[:] = [e for e in edges if not (e['from']==test_id and e['kind']=='calls')]
            def edge(a,b,k):
                edges.append({'from':a,'to':b,'kind':k,'evidence':proof})
            edge(setup,self.symbol_id('App','Work'),'calls')
            edge(base,setup,'declares')
            edge(fixture,test_id,'declares')
            if inherited: edge(fixture,base,'inherits')
            return result, error
        self.analyzer_result = analyze
        self.build()

    def check_lifecycle(self, inherited):
        self.lifecycle_graph(inherited)
        q = self.symbol_id('App','Work')
        result = ea.test_knowledge(self.store,q,max_bytes=100000)
        self.assertEqual([x['test']['name'] for x in result['tests']], ['Checks'])
        self.assertTrue(result['tests'][0]['fixture_lifecycle'])
        path = result['tests'][0]['impact_path']
        self.assertTrue(any(x['kind']=='declares' for x in path))
        if inherited: self.assertTrue(any(x['kind']=='inherits' for x in path))
        impact = ea.impact(self.store,query=q,max_bytes=100000)
        self.assertEqual([x['name'] for x in impact['required_test_candidates']], ['Demo.Tests.Checks'])
        self.assertFalse(impact['required_test_candidates'][0]['execution_coverage'])
        shallow = ea.impact(self.store,query=q,depth=1,max_bytes=100000)
        self.assertTrue(shallow['partial'])

    def test_cr02_fixture_setup(self):
        self.check_lifecycle(False)

    def test_cr02_inherited_fixture_setup(self):
        self.check_lifecycle(True)

    def test_cr03_gap_filter_preserves_evidence_diagnostics(self):
        (self.root/'Core/Source.cs').write_text('namespace Demo; public class ChangedCore {}')
        self.commit()
        full = ei.gaps(self.store,max_bytes=100000)
        filtered = ei.gaps(self.store,'evidence',max_bytes=100000)
        expected = [r for r in full['gaps'] if 'evidence' in canonical_json(r).casefold()]
        self.assertTrue(expected)
        self.assertEqual(filtered['gaps'], expected)
        self.assertEqual(filtered['checked_claims'],full['checked_claims'])
        self.assertEqual(filtered['partial'],full['partial'])
        # When the freshness budget is exhausted even a gap-type query must
        # report remaining work. An exact ID gets priority over other claims.
        target=expected[-1]['id']
        with patch.object(ei,'MAX_CLAIM_FRESHNESS_CHECKS',1):
            partial=ei.gaps(self.store,'evidence',max_bytes=100000)
            self.assertEqual(partial['checked_claims'],1)
            self.assertGreater(partial['unchecked_claims'],0)
            self.assertTrue(partial['partial'])
            exact=ei.gaps(self.store,target,max_bytes=100000)
            self.assertTrue(any(x['id']==target and x['kind']=='evidence' for x in exact['gaps']))
            self.assertTrue(exact['partial'])

    def test_cr04_index_content_and_concurrent_edit(self):
        f = self.root/'Core/Source.cs'
        def stage(name):
            f.write_text(f'public class {name} {{}}')
            git(self.root,'add','Core/Source.cs')
            f.write_text('public class Unstaged {}')
        stage('StagedA')
        first = fo.overlay(self.store,max_bytes=100000)
        stage('StagedB')
        second = fo.overlay(self.store,max_bytes=100000)
        self.assertNotEqual(first['fingerprint'], second['fingerprint'])
        a,b = (next(x for x in r['changes'] if x['path']=='Core/Source.cs') for r in (first,second))
        self.assertEqual(a['worktree'],b['worktree'])
        self.assertNotEqual(a['index_entries'], b['index_entries'])
        original=fo.read_current
        changed=False
        def during(root,path,remaining):
            nonlocal changed
            result=original(root,path,remaining)
            if not changed:
                stage('StagedC')
                changed=True
            return result
        with patch.object(fo,'read_current',side_effect=during):
            self.assertEqual(fo.overlay(self.store)['result'],'overlay-changed-during-read')

    def test_cr05_dictionary_fallback_preserves_selection(self):
        er.manage(self.store,{'action':'term','id':'core','expected_revision':0,'data':{
            'canonical':'Core','aliases':['ЯдроФункционала'],'definition':'Core project',
            'source':{'kind':'user','reference':'Reviewed vocabulary'},'targets':[],'status':'active'}})
        args=(4000,10,False,(),True,'coding')
        expected=cp.deliver(self.store,'ЯдроФункционала Core',*args,None,False)
        actual=cp.deliver(self.store,'ЯдроФункционала',*args,{},True)
        self.assertTrue(expected['claims'])
        self.assertEqual(actual['claims'],expected['claims'])
        self.assertEqual(actual['evidence'],expected['evidence'])
        self.assertLessEqual(len(canonical_json(actual).encode()),4000)

    def test_cr06_scope_and_negative_execution(self):
        claim=self.requirement()
        node=self.endpoint('Core','Work')
        test=self.endpoint('Tests','Checks','test')
        self.link('implementation',node,claim,'implements')
        self.link('test',claim,test,'verified_by')
        for options in ({'configuration':'Release'},{'solution':'Other.slnx'},{'target':'net9.0'}):
            scoped=ei.gaps(self.store,max_bytes=100000,**options)
            self.assertEqual({r['kind'] for r in scoped['gaps'] if r['id']=='cf.claim'},{'implementation','tests'})
        self.assertFalse(self.coverage()['review_required'])
        for outcome in ('Failed','Skipped','Inconclusive','Passed'):
            with self.subTest(outcome=outcome):
                xml=self.base/'nunit.xml'
                xml.write_text(f'<test-run><test-case fullname="Demo.Tests.Checks" result="{outcome}"/></test-run>')
                run=ea.import_results(self.store,xml,node['revision'],'Demo.slnx','Debug','net10.0')['run']
                with self.store.connection() as db: case=er.latest(db,'run')[run]['data']['cases'][0]['id']
                self.link('execution-'+outcome,claim,{'kind':'test_result','run':run,'case':case},'verified_by')
                self.assertTrue(self.coverage()['review_required'])
        self.assertEqual(set(self.coverage()['test_execution_review_links']),{'execution-Failed','execution-Skipped','execution-Inconclusive'})
        self.assertTrue(any(r['kind']=='tests' and r['id']=='cf.claim' for r in ei.gaps(self.store,max_bytes=100000)['gaps']))

    def test_cr06_execution_only_scope_and_review(self):
        claim=self.requirement()
        node=self.endpoint('Core','Work')
        self.link('implementation',node,claim,'implements')
        xml=self.base/'nunit.xml'
        xml.write_text('<test-run><test-case fullname="Demo.Tests.Checks" result="Passed"/></test-run>')
        run=ea.import_results(self.store,xml,node['revision'],'Demo.slnx','Release','net10.0')['run']
        with self.store.connection() as db: case=er.latest(db,'run')[run]['data']['cases'][0]['id']
        self.link('release-execution',claim,{'kind':'test_result','run':run,'case':case},'verified_by')
        debug=ei.gaps(self.store,max_bytes=100000)
        self.assertTrue(any(x['id']=='cf.claim' and x['kind']=='tests' for x in debug['gaps']))
        release=ei.gaps(self.store,configuration='Release',solution='Demo.slnx',max_bytes=100000)
        self.assertFalse(any(x['id']=='cf.claim' and x['kind']=='tests' for x in release['gaps']))
        self.assertFalse(self.coverage()['compatible_build_coverage'])
        self.assertTrue(self.coverage()['review_required'])
        xml.write_text('<test-run><test-case fullname="Demo.Tests.Checks" result="Passed"/></test-run>')
        run=ea.import_results(self.store,xml,node['revision'],'Demo.slnx','Debug','net10.0')['run']
        with self.store.connection() as db: case=er.latest(db,'run')[run]['data']['cases'][0]['id']
        self.link('debug-pass',claim,{'kind':'test_result','run':run,'case':case},'verified_by')
        self.assertTrue(self.coverage()['compatible_build_coverage'])
        self.assertFalse(self.coverage()['review_required'])
        xml.write_text('<test-run><test-case fullname="Demo.Tests.Checks" result="Failed"/></test-run>')
        run=ea.import_results(self.store,xml,node['revision'],'Demo.slnx','Debug','net10.0')['run']
        with self.store.connection() as db: case=er.latest(db,'run')[run]['data']['cases'][0]['id']
        self.link('debug-execution',claim,{'kind':'test_result','run':run,'case':case},'verified_by')
        self.assertTrue(self.coverage()['review_required'])
        debug=ei.gaps(self.store,max_bytes=100000)
        self.assertTrue(any(x['id']=='cf.claim' and x['kind']=='tests' and 'Failed' in x['reason'] for x in debug['gaps']))

    def test_project_switch_does_not_share_dictionary_or_claims(self):
        other=prior.RemainingFixture('test_k23_role_and_verified_delta')
        try:
            other.setUp()
            (other.root/'ExtraUnique.cs').write_text('namespace Demo; public class ExtraUnique {}')
            other.commit()
            manual_knowledge.run(other.store,initialize=False)
            self.term()
            with read_snapshot.ReadSnapshot(durable=True,force=True).activate():
                for st,found,terms in ((self.store,False,True),(other.store,True,False),
                                       (self.store,False,True),(other.store,True,False)):
                    self.assertEqual(bool(st.context('ExtraUnique',32000,10,False,primary=True)['claims']),found)
                    self.assertEqual(bool(ei.dictionary(st,'Тип лицензии')['terms']),terms)
        finally:
            other.doCleanups()

    def test_cr07_wrong_revision_rejected(self):
        expected=self.store.export()['records']['claims'][0]['id']
        primary=git(self.root,'rev-parse','HEAD').strip()
        request={'cases':[{'id':'case','task':'Core Source','expected':[expected]}],'repeats':2,'paired_runs':[{
            'id':'case','model':'fixture','revision':'f'*40,
            'with_knowledge':{'success':True,'tokens':3,'elapsed_ms':4},
            'without_knowledge':{'success':True,'tokens':6,'elapsed_ms':8}}]}
        with self.assertRaisesRegex(KnowledgeError,'eval-pair-revision-mismatch'):
            ke.measure(self.store,request)
        request['paired_runs'][0]['revision']=primary
        report=ke.measure(self.store,request)
        self.assertEqual(report['paired_comparison']['revision'],primary)
        self.assertEqual(report['paired_comparison']['token_reduction_fraction'],.5)


if __name__ == '__main__':
    unittest.main()
