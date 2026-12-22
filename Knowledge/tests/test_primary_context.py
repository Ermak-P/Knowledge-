"""Native context is bounded by verified committed sources, not feature churn."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from fixtures import fixture, git, initialized, approve
from knowledge.core import discovery, discovery_source, lifecycle, discovery_freshness
from knowledge.core.retrieval import ContextEngine


class PrimaryContextTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        fixture(self.root)
        self.store=initialized(self.root)
        self.ref='refs/remotes/origin/develop'
        git(self.root,'update-ref',self.ref,'HEAD')
        git(self.root,'symbolic-ref','refs/remotes/origin/HEAD',self.ref)
        # Local-only simulation of a verified remote-default commit.
        discovery.automatic_scan(self.store)
        approve(self.store)

    def test_native_context_uses_primary_not_working_tree(self):
        (self.root/'Tests/Independent.cs').write_text('public class FeatureOnly {}\n')
        with patch.object(discovery_freshness,'analysis_scope',side_effect=AssertionError('full worktree analysis')), \
             patch.object(discovery_source,'inventory',side_effect=AssertionError('full worktree inventory')):
            result=self.store.context('Independent',primary=True)
        scope=result['diagnostics']['verification_scope']
        self.assertEqual(scope['kind'],'primary-snapshot')
        self.assertEqual(scope['revision'],git(self.root,'rev-parse',self.ref))
        self.assertFalse(scope['working_tree_verified'])
        self.assertTrue(any('Independent' in c['statement'] for c in result['claims']),result)
        self.assertTrue(all(c['current']['freshness']['verification_scope']=='primary-snapshot' for c in result['claims']))
        normal=self.store.context('Independent')
        self.assertFalse(normal['claims'],normal)

    def test_new_primary_ref_requires_explicit_refresh(self):
        (self.root/'Tests/Independent.cs').write_text('public class Changed {}\n')
        git(self.root,'add','Tests/Independent.cs')
        git(self.root,'commit','-m','changed primary')
        git(self.root,'update-ref',self.ref,'HEAD')
        with patch.object(discovery_source,'inventory',side_effect=AssertionError('full worktree inventory')):
            result=self.store.context('Independent',primary=True)
        self.assertEqual(result['result'],'primary-snapshot-refresh-required',result)
        self.assertTrue(result['partial'])
        self.assertFalse(result['claims'])
        self.assertIn('/knowledge-update',result['message'])

    def test_shortlist_checks_only_ranked_claims(self):
        with patch.object(lifecycle,'active',wraps=lifecycle.active) as active:
            result=self.store.context('Independent',primary=True)
        selected=active.call_args.kwargs['identifiers']
        scope=result['diagnostics']['verification_scope']
        self.assertTrue(result['claims'],result)
        self.assertEqual(len(selected),scope['verified_graph_records'])
        self.assertLess(len(selected),self.store.validate()['counts']['claims'])

    def test_incremental_primary_scope_keeps_unmodified_identity(self):
        (self.root/'Tests/Other.cs').write_text('public class Other {}\n')
        git(self.root,'add','Tests/Other.cs')
        git(self.root,'commit','-m','advance primary')
        git(self.root,'update-ref',self.ref,'HEAD')
        result=discovery.automatic_scan(self.store)
        self.assertEqual(result['mode'],'incremental',result)
        approve(self.store)
        with patch.object(discovery_freshness,'analysis_scope',side_effect=AssertionError('full worktree analysis')):
            current=self.store.context('Independent',primary=True)
        self.assertTrue(any('Independent' in c['statement'] for c in current['claims']),current)

    def test_project_token_does_not_expand_focused_russian_query(self):
        from fixtures import legacy_addition
        claims=[];evidence=[]
        for i in range(80):
            name='Campaign' if i==0 else 'Widget'+str(i)
            record=legacy_addition('fixture.'+name,'IPM declares '+name)['records']
            claims.extend(record['claims']);evidence.extend(record['evidence'])
        records={'claims':claims,'evidence':evidence,'relationships':[]}
        engine=ContextEngine()
        result=engine.rank(records,'Что такое кампания в IPM?',focus=True)
        self.assertEqual([item[1] for item in result],['fixture.Campaign'])
