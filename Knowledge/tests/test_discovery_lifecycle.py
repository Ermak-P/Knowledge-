"""Discovery identity, coverage, source drift and bounded extraction."""
import json
from shutil import copytree
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from knowledge.core import lifecycle as life, discovery as disc
from knowledge.core import discovery_source
from knowledge.core.util import KnowledgeError, canonical_json, digest
from fixtures import addition, fixture, initialized, approve, git


class DiscoveryIdentityTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name);fixture(self.root)
        (self.root/'Tests/Independent.cs').write_text('public class UniqueDeclared {}\n')
        git(self.root,'add','-A');git(self.root,'commit','-m','synthetic committed unique declaration')
        self.s=initialized(self.root)
    def tearDown(self):self.tmp.cleanup()
    def initial(self):
        scan=disc.scan(self.s,max_files=100);approve(self.s)
        return next(o for o in scan['observations'] if o['subject']=='UniqueDeclared')['id'],git(self.root,'rev-parse','HEAD')
    def after(self,base):
        git(self.root,'add','-A');git(self.root,'commit','-m','synthetic after')
        return disc.scan(self.s,max_files=100,base=base,head='HEAD')
    def retire(self):
        identifier,base=self.initial();(self.root/'Tests/Independent.cs').unlink();scan=self.after(base)
        rec=disc.reconcile(self.s,scan['id']);self.assertTrue(rec['proposal']);self.s.submit(rec['proposal']);pid=approve(self.s)
        return identifier,pid

    def test_excluded_live_build_source_cannot_prove_removal(self):
        identifier,base=self.initial();directory=self.root/'Tests/build';directory.mkdir();(self.root/'Tests/Independent.cs').rename(directory/'Independent.cs')
        scan=self.after(base);rec=disc.reconcile(self.s,scan['id'])
        self.assertTrue(scan['complete']);self.assertIsNone(rec['proposal'])
        row=next(r for r in rec['claims'] if r['id']==identifier)
        self.assertEqual(row['classification'],'not-verifiable');self.assertTrue(row['coverage_gaps'])

    def test_unsupported_source_and_links_are_not_negative_evidence(self):
        identifier,base=self.initial();(self.root/'Tests/Independent.cs').unlink()
        (self.root/'Tests/Existing.vb').write_text('Public Class UniqueDeclared\nEnd Class\n')
        rec=disc.reconcile(self.s,self.after(base)['id']);self.assertIsNone(rec['proposal'])
        self.assertTrue(rec['negative_evidence_gaps'])

    def test_reviewed_meaning_is_not_retired_with_removed_source(self):
        extra=self.root/'Tests/Other.cs';extra.write_text('public class OtherDeclared {}\n')
        git(self.root,'add','-A');git(self.root,'commit','-m','second independent declaration')
        identifier,base=self.initial()
        claims=self.s.export()['records']['claims']
        first=next(c for c in claims if c['id']==identifier)
        second=next(c for c in claims if 'OtherDeclared' in c['statement'])
        historical=dict(first,statement='UniqueDeclared was declared in Tests in the recorded earlier source snapshot.',provenance={'actor':'human-reviewer','method':'reviewed-historical-statement'})
        reviewed=dict(second,statement='Reviewed assertion with a different meaning.')
        self.s.submit(life.batch([life.op('update','claims',c['id'],1,c) for c in (historical,reviewed)],'reviewed history'));approve(self.s)
        (self.root/'Tests/Independent.cs').unlink();extra.unlink()
        rec=disc.reconcile(self.s,self.after(base)['id'])
        self.assertIsNone(rec['proposal'])
        for claim in (historical,reviewed):
            self.assertEqual(self.s.lookup('claims',claim['id'])['record'],claim)
            self.assertEqual(len(life.history(self.s,claim['id'])['revisions']),2)

    def test_namespaces_do_not_collapse_and_removal_does_not_transfer_history(self):
        (self.root/'Tests/Independent.cs').write_text('namespace A { public class Independent : System.Exception {} }\n')
        (self.root/'Tests/Other.cs').write_text('namespace B { public class Independent : System.Object {} }\n')
        (self.root/'Tests/UnicodeOne.cs').write_text('namespace Первый; public class Same {}\n',encoding='utf-8')
        (self.root/'Tests/UnicodeTwo.cs').write_text('namespace Второй; public class Same {}\n',encoding='utf-8')
        first=disc.scan(self.s,max_files=1)
        done=disc.scan(self.s,first['id'],100);approve(self.s)
        unicode=[o for o in done['observations'] if o['subject']=='Same']
        self.assertEqual(len(unicode),2);self.assertEqual(len({o['id'] for o in unicode}),2)
        self.assertTrue(all(self.s.lookup('claims',o['id'])['freshness']['trusted'] for o in unicode))
        types=[o for o in done['observations'] if o['subject']=='Independent']
        self.assertEqual(len(types),2);self.assertEqual(len({o['id'] for o in types}),2)
        a=next(o for o in types if 'A.Independent' in o['statement']);b=next(o for o in types if 'B.Independent' in o['statement'])
        self.assertTrue(self.s.lookup('claims',a['id'])['freshness']['trusted'])
        (self.root/'Tests/Independent.cs').unlink();disc.scan(self.s,max_files=100);approve(self.s)
        self.assertFalse(self.s.lookup('claims',a['id'])['freshness']['trusted'])
        self.assertEqual(len(life.history(self.s,a['id'])['revisions']),1)
        self.assertIn('B.Independent',self.s.lookup('claims',b['id'])['record']['statement'])

    def test_partial_and_same_scope_collision_abstain_after_import(self):
        identifier,_=self.initial()
        (self.root/'Tests/Other.cs').write_text('public class UniqueDeclared : System.Object {}\n')
        scan=disc.scan(self.s,max_files=100)
        self.assertIn(identifier,scan['ambiguous']);self.assertNotIn(identifier,[o['id'] for o in scan['observations']])
        self.assertFalse(self.s.lookup('claims',identifier)['freshness']['trusted'])
        self.assertEqual(len(life.history(self.s,identifier)['revisions']),1)
        # Different namespace types are supported; partial declarations are explicitly withheld.
        (self.root/'Tests/Partial.cs').write_text('public partial class PartialThing {}\n')
        scan=disc.scan(self.s,max_files=100);self.assertFalse(any(o['subject']=='PartialThing' for o in scan['observations']))

    def test_nested_identity_and_legacy_store_compatibility(self):
        (self.root/'Tests/Types.cs').write_text('namespace A; public class Outer { public class Inner {} }\npublic class Other { public class Inner {} }\n')
        scan=disc.scan(self.s,max_files=100)
        nested=[o for o in scan['observations'] if o['subject']=='Inner'];self.assertEqual(len(nested),2);self.assertEqual(len({o['id'] for o in nested}),2)
        approve(self.s)
        # Existing historical payload/history is retained, not reassigned to a v3 entity.
        from fixtures import addition
        import hashlib
        identifier='scan.'+digest(['Tests','declaration','LegacyOnly'])[:32]
        path=self.root/'Tests/Legacy.cs';path.write_text('public class LegacyOnly {}\n')
        old=addition(identifier,'Tests declares class LegacyOnly.')
        old['operations'][0]['payload']['provenance']={'actor':'deterministic-discovery','method':'dotnet-lexical-v2'}
        old['operations'][1]['payload'].update(source='Tests/Legacy.cs',location='Tests/Legacy.cs#L1',description='public class LegacyOnly {}',content_hash='sha256:'+hashlib.sha256(path.read_bytes()).hexdigest(),provenance={'actor':'deterministic-discovery','method':'dotnet-lexical-v2'})
        self.s.submit(old);approve(self.s);before=life.history(self.s,identifier)
        scan=disc.scan(self.s,max_files=100)
        self.assertEqual(life.history(self.s,identifier),before);self.assertFalse(self.s.lookup('claims',identifier)['freshness']['trusted'])
        self.assertTrue(any(identifier in item['legacy_ids'] for item in scan['compatibility']))

    def test_returned_entity_requires_new_approval_and_preserves_history(self):
        identifier,oldpid=self.retire();(self.root/'Tests/Independent.cs').write_text('public class UniqueDeclared {}\n')
        disc.scan(self.s,max_files=100);p=self.s.prepare();self.assertTrue(p['ok'])
        operations=[o for v in p['candidates'].values() for o in v['operations']]
        self.assertTrue(any(o['id']==identifier and o['action']=='reactivate' for o in operations))
        self.assertEqual(life.history(self.s,identifier)['revisions'][-1]['lifecycle'],'retired')
        self.s.apply(p['fingerprint'],p['fingerprint']);self.s.acknowledge(p['fingerprint'])
        self.s.apply(oldpid,oldpid);self.s.acknowledge(oldpid)
        self.assertEqual([v['lifecycle'] for v in life.history(self.s,identifier)['revisions']],['active','retired','active'])
        self.assertTrue(self.s.lookup('claims',identifier)['freshness']['trusted'])

    def test_rejected_return_and_source_drift_are_not_silently_replayed(self):
        identifier,_=self.retire();(self.root/'Tests/Independent.cs').write_text('public class UniqueDeclared {}\n');disc.scan(self.s,max_files=100)
        cid=next(q['id'] for q in self.s.status()['queue'] if q['status']=='pending');life.dispose(self.s,cid,'deferred','review return')
        (self.root/'README.md').write_text('unrelated docs');disc.scan(self.s,max_files=100)
        self.assertEqual(len([q for q in self.s.status()['queue'] if q['status']=='deferred']),1)
        life.dispose(self.s,cid,'pending','review resumed');p=self.s.prepare()['fingerprint']
        # Source drift since the deferred proposal forces rescan/new review, never reuses old authority.
        with self.assertRaises(KnowledgeError):self.s.apply(p,p)
        self.assertEqual(life.history(self.s,identifier)['revisions'][-1]['lifecycle'],'retired')

    def test_ignored_source_is_not_labeled_committed(self):
        (self.root/'.gitignore').write_text('Tests/Ignored.cs\n');git(self.root,'add','.gitignore');git(self.root,'commit','-m','synthetic ignore rule')
        (self.root/'Tests/Ignored.cs').write_text('public class IgnoredYetCompiled {}\n')
        scan=disc.scan(self.s,max_files=100);self.assertEqual(scan['snapshot']['snapshot_kind'],'working-tree-with-hashes')
        self.assertEqual(scan['snapshot']['files']['Tests/Ignored.cs']['git_state'],'ignored')
        self.assertTrue(any(d['path']=='Tests/Ignored.cs' and d['status']=='!!' for d in scan['snapshot']['dirty']))
        self.assertTrue(any(o['subject']=='IgnoredYetCompiled' for o in scan['observations']))
        candidates=self.s.prepare()['candidates'];self.assertTrue(candidates)
        self.assertTrue(all(v['source']['kind']=='working-tree-with-hashes' for v in candidates.values()))

    def test_reactivation_approval_is_bound_to_current_source(self):
        identifier,_=self.retire();(self.root/'Tests/Independent.cs').write_text('public class UniqueDeclared {}\n');disc.scan(self.s,max_files=100)
        plan=self.s.prepare();self.assertTrue(plan['ok']);pid=plan['fingerprint']
        with self.assertRaises(KnowledgeError):self.s.apply(pid,'sha256:'+'0'*64)
        (self.root/'Tests/Independent.cs').write_text('public class UniqueDeclared : System.Object {}\n')
        with self.assertRaises(KnowledgeError):self.s.apply(pid,pid)
        self.assertEqual(life.history(self.s,identifier)['revisions'][-1]['lifecycle'],'retired')

    def test_return_reports_retired_edges_without_silently_restoring_them(self):
        identifier,base=self.initial();claim=self.s.lookup('claims',identifier)['record']
        target=next(c for c in self.s.export()['records']['claims'] if c['id']!=identifier)
        relation=dict(id='synthetic.return.edge',type='depends_on',**{'from':identifier,'to':target['id']},provenance={'actor':'synthetic','method':'fixture'})
        self.s.submit(life.batch([life.op('update','claims',identifier,1,dict(claim,depends_on=[target['id']])),life.op('add','relationships',relation['id'],0,relation)],'reviewed dependency'));approve(self.s)
        (self.root/'Tests/Independent.cs').unlink();scan=self.after(base);self.s.submit(disc.reconcile(self.s,scan['id'])['proposal']);approve(self.s)
        (self.root/'Tests/Independent.cs').write_text('public class UniqueDeclared {}\n');scan=disc.scan(self.s,max_files=100)
        self.assertTrue(any(relation['id'] in item['relationships'] for item in scan['reintroductions']))
        approve(self.s);self.assertEqual(life.history(self.s,relation['id'])['revisions'][-1]['lifecycle'],'retired')

    def test_identical_non_entity_occurrences_merge_only_the_same_assertion(self):
        (self.root/'Api/Program.cs').write_text('services.AddDbContext<Context>();\nservices.AddDbContext<Context>();\n')
        scan=disc.scan(self.s,max_files=100);facts=[o for o in scan['observations'] if o['category']=='persistence']
        self.assertEqual(len(facts),1);self.assertEqual(len(facts[0]['occurrences']),2);approve(self.s)
        self.assertTrue(self.s.lookup('claims',facts[0]['id'])['freshness']['trusted'])

    def test_custom_compile_include_cannot_hide_live_source_in_another_project(self):
        identifier,base=self.initial()
        destination=self.root/'Api/build';destination.mkdir();(self.root/'Tests/Independent.cs').rename(destination/'Shared.cs')
        (self.root/'Tests/Tests.csproj').write_text('<Project Sdk="Microsoft.NET.Sdk">\n<ItemGroup><Compile Include="../Api/build/Shared.cs" /></ItemGroup>\n</Project>\n')
        scan=self.after(base);rec=disc.reconcile(self.s,scan['id'])
        self.assertFalse(any(op['id']==identifier for op in (rec['proposal'] or {}).get('operations',[])))
        self.assertTrue(any(g['project']=='Tests/Tests.csproj' and 'custom source' in g['reason'] for g in rec['negative_evidence_gaps']))


class SourceReverificationTests(unittest.TestCase):
    def test_unsupported_lexical_forms_and_ambiguous_project_ownership(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);ambiguous=root/'Ambiguous';ambiguous.mkdir()
            for name in ('First','Second'):
                (ambiguous/(name+'.csproj')).write_text('<Project Sdk="Microsoft.NET.Sdk" />\n')
            (ambiguous/'Type.cs').write_text('public class UniqueDeclared {}\n')
            (root/'Other.cs').write_text('namespace @class; public class Unresolved {}\n')
            (root/'Record.cs').write_text('public record struct RecordValue(int Value);\n')
            s=initialized(root);scan=disc.scan(s,max_files=100)
            paths={'Ambiguous/Type.cs','Other.cs','Record.cs'}
            self.assertFalse(any(o['path'] in paths for o in scan['observations']))
            self.assertTrue(paths.issubset({g['path'] for g in scan['gaps']}))
            self.assertFalse(any(o['payload'] and o['payload'].get('id') in scan['ambiguous']
                                 for q in s.export()['queue'] for o in q['payload']['operations']))

    def test_same_named_projects_have_distinct_ids_and_statements(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);s=initialized(root)
            for directory in ('One','Two'):
                project=root/directory;project.mkdir();(project/'Shared.csproj').write_text('<Project Sdk="Microsoft.NET.Sdk" />\n')
                (project/'Type.cs').write_text('namespace N; public class Same {}\n')
            scan=disc.scan(s,max_files=100);approve(s)
            types=[o for o in scan['observations'] if o['subject']=='Same'];self.assertEqual(len(types),2)
            self.assertEqual(len({o['id'] for o in types}),2)
            self.assertTrue(all(s.lookup('claims',o['id'])['freshness']['trusted'] for o in types))

    def test_gapped_scan_artifact_reuses_extraction(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);store=initialized(root)
            (root/'A.cs').write_text('public class A {}')
            (root/'Project.csproj').write_text('<Project Sdk="Microsoft.NET.Sdk"/>')
            (root/'B.cs').write_text('public class a {}')
            (root/'broken.json').write_text('{invalid')
            state=disc.scan(store,max_files=100)
            self.assertEqual(state['state'],'COMPLETED_WITH_GAPS')
            saved=disc.status(store,state['id']);queue=store.status()['queue']
            recovered=disc.completed_artifact(store,state['id'])
            self.assertTrue(recovered['extraction_reused']);self.assertFalse(recovered['fresh_scan_started'])
            plan=store.prepare();self.assertTrue(plan['ok'],plan['blocked'])
            self.assertEqual(saved,disc.status(store,state['id']));self.assertEqual(queue,store.status()['queue'])

    def test_automatic_same_id_revision_rename_and_config_drift(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);s=initialized(root);r=disc.scan(s,max_files=100);approve(s)
            c=next(c for c in s.export()['records']['claims'] if 'Independent' in c['statement'])
            (root/'Tests/Independent.cs').write_text('public class Independent : System.Object {}\n')
            disc.scan(s,max_files=100);approve(s)
            versions=life.history(s,c['id'])['revisions'];self.assertEqual(len(versions),2);self.assertIn('System.Object',versions[-1]['record']['statement'])
            (root/'Tests/Independent.cs').rename(root/'Tests/Renamed.cs');disc.scan(s,max_files=100);approve(s)
            versions=life.history(s,c['id'])['revisions'];self.assertEqual(len(versions),3)
            self.assertEqual(s.lookup('claims',c['id'])['record']['status'],'CONFIRMED');self.assertTrue(s.lookup('claims',c['id'])['freshness']['trusted'])
            r=disc.scan(s,max_files=1);old=discovery_source.LIMIT
            try:
                discovery_source.LIMIT=old+1
                with self.assertRaisesRegex(KnowledgeError,'stale-scan'):disc.scan(s,r['id'])
            finally:discovery_source.LIMIT=old

class BoundedExtractionTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name)
        tests=self.root/'Tests';tests.mkdir()
        (tests/'Tests.csproj').write_text('<Project Sdk="Microsoft.NET.Sdk" />\n')
        (tests/'Independent.cs').write_text('public class Independent {}\n')
        (tests/'Other.cs').write_text('public class Other {}\n')
        self.s=initialized(self.root)
    def tearDown(self):self.tmp.cleanup()

    def test_initial_resume_and_completion_reuse_real_bounded_extraction(self):
        result=disc.scan(self.s,max_files=1)
        self.assertEqual(result['work']['extracted_this_call'],1)
        while result['work']['remaining_files']:
            result=disc.scan(self.s,result['id'],1)
            self.assertLessEqual(result['work']['extracted_this_call'],1)
        self.assertTrue(result['complete'],result['state'])
        again=disc.scan(self.s,result['id'],1)
        self.assertEqual(again['work']['extracted_this_call'],0)
        self.assertEqual(again['observations'],result['observations'])
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);copytree(self.root/'Tests',root/'Tests')
            other=initialized(root);full=disc.scan(other,max_files=100)
            self.assertEqual(result['observations'],full['observations'])
            def semantic(store):
                operations=sorted([v['payload']['operations'] for v in store.export()['queue']],key=canonical_json)
                for ops in operations:
                    for op in ops:
                        if op['payload']:
                            op['payload'].pop('captured_at',None);op['payload'].pop('last_verified',None)
                return operations
            self.assertEqual(semantic(self.s),semantic(other))
        saved=disc.status(self.s,result['id']);queue=self.s.status()['queue']
        artifact=disc.completed_artifact(self.s,result['id'])
        self.assertTrue(artifact['extraction_reused']);self.assertFalse(artifact['fresh_scan_started'])
        self.assertEqual(saved,disc.status(self.s,result['id']));self.assertEqual(queue,self.s.status()['queue'])
        approve(self.s)
        (self.root/'Tests/New.cs').write_text('public class NewlyAdded {}\n')
        result=disc.scan(self.s,max_files=1)
        self.assertFalse(result['complete'])
        self.assertTrue(result['impact']['direct_claims'])
        self.assertEqual(result['work']['extracted_this_call'],1)
        resumed=disc.scan(self.s,result['id'],1)
        self.assertLessEqual(resumed['work']['extracted_this_call'],1)


    def test_late_collision_withholds_first_and_drift_invalidates_resume(self):
        (self.root/'Tests/Independent.cs').write_text('public class Collision {}\n')
        (self.root/'Tests/ZCollision.cs').write_text('public class Collision : System.Object {}\n')
        real=discovery_source.extract
        with patch.object(discovery_source, 'extract',wraps=real) as observer:
            result=disc.scan(self.s,max_files=1)
            while result['work']['remaining_files']:
                self.assertFalse(self.s.export()['records']['claims'])
                self.assertFalse(self.s.status()['queue'])
                result=disc.scan(self.s,result['id'],1)
            self.assertEqual(observer.call_count,len(result['coverage']))
        self.assertFalse(any(o['subject']=='Collision' for o in result['observations']));self.assertTrue(result['ambiguous'])
        approve(self.s);self.assertFalse(self.s.context('Collision')['claims'])
        (self.root/'Tests/Another.cs').write_text('public class Another {}\n')
        with self.assertRaisesRegex(KnowledgeError,'stale-scan'):disc.scan(self.s,result['id'],1)


class AutomaticDiscoveryTests(unittest.TestCase):
    def test_remote_default_only_with_dirty_feature_and_exact_approval(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/'project';root.mkdir();fixture(root);git(root,'branch','-M','development')
            remote=Path(tmp)/'origin';git(tmp,'init','--bare',str(remote))
            git(root,'remote','add','origin',str(remote));git(root,'push','origin','development')
            git(root,'symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/development')
            store=initialized(root)
            git(root,'checkout','-b','feature')
            feature=root/'Tests/Feature.cs';feature.write_text('public class FeatureOnly {}\n')
            git(root,'add','Tests/Feature.cs');git(root,'commit','-m','feature only')
            feature.write_text('public class DirtyOnly {}\n')
            first=disc.automatic_scan(store,2)
            self.assertEqual(first['mode'],'full')
            self.assertEqual(first['branch'],'refs/remotes/origin/development')
            self.assertGreater(first['candidate_count'],0)
            self.assertFalse(store.export()['records']['claims'])
            queue=store.export()['queue']
            self.assertTrue(all(row['payload']['source']['kind']=='primary-commit' for row in queue))
            self.assertFalse(any('FeatureOnly' in canonical_json(row) or 'DirtyOnly' in canonical_json(row) for row in queue))
            self.assertEqual(disc.automatic_scan(store)['state'],'SKIPPED')
            old_plan=store.prepare();self.assertTrue(old_plan['ok'],old_plan)
            git(root,'stash','push','-m','fixture dirty')
            git(root,'checkout','development')
            (root/'Tests/Main.cs').write_text('public class MainOnly {}\n')
            git(root,'add','Tests/Main.cs');git(root,'commit','-m','new primary')
            git(root,'push','origin','development')
            git(root,'checkout','feature');git(root,'stash','pop')
            old_head=git(root,'rev-parse','HEAD');old_status=git(root,'status','--porcelain')
            with self.assertRaisesRegex(KnowledgeError,'stale-plan'):
                store.apply(old_plan['fingerprint'],old_plan['fingerprint'])
            newer=disc.automatic_scan(store,2)
            self.assertEqual(newer['mode'],'incremental')
            self.assertIn('Tests/Main.cs',newer['changed_paths'])
            self.assertEqual(old_head,git(root,'rev-parse','HEAD'))
            self.assertEqual(old_status,git(root,'status','--porcelain'))
            self.assertEqual(feature.read_text(),'public class DirtyOnly {}\n')
            approve(store)
            claims=store.export()['records']['claims']
            self.assertTrue(any('MainOnly' in c['statement'] for c in claims))
            self.assertTrue(any('Independent' in c['statement'] for c in claims))
            self.assertFalse(any('FeatureOnly' in c['statement'] or 'DirtyOnly' in c['statement'] for c in claims))

    def test_learning_keeps_user_rules_and_requires_primary_source(self):
        import hashlib
        from knowledge.core.learning import learn,project_rules
        from knowledge.core.operations import OperationalStore
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/'project';root.mkdir();fixture(root);git(root,'branch','-M','main')
            remote=Path(tmp)/'origin';git(tmp,'init','--bare',str(remote))
            git(root,'remote','add','origin',str(remote));git(root,'push','origin','main')
            git(root,'symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main')
            store=initialized(root);git(root,'checkout','-b','feature');disc.automatic_scan(store)
            source=root/'Tests/Independent.cs'
            primary_hash='sha256:'+hashlib.sha256(source.read_bytes()).hexdigest()
            feature=root/'Tests/Experimental.cs';feature.write_text('public class Experimental {}\n')
            user={'id':'session:12:quote','text':'Интеграционные тесты должны использовать TestBase.'}
            observation={'path':'Tests/Independent.cs','line':1,'anchor':'public class Independent {}',
                         'statement':'The existing independent test fixture is available for reuse.','hashes':[primary_hash]}
            experimental={'path':'Tests/Experimental.cs','line':1,'anchor':'public class Experimental {}',
                          'statement':'Experimental feature fixture.','hashes':['sha256:'+hashlib.sha256(feature.read_bytes()).hexdigest()]}
            result=learn(store,{'user':[user],'observations':[observation,experimental]})
            self.assertEqual((result['saved_rules'],result['candidate_count'],result['rejected']),(1,1,1),result)
            repeated=learn(store,{'user':[user],'observations':[observation]})
            self.assertEqual((repeated['duplicate_rules'],repeated['candidate_count']),(1,0))
            self.assertEqual(len(OperationalStore(root).records()['records']),1)
            self.assertEqual(project_rules(root,'Implement calculator')['testing'][0]['text'],user['text'])
            self.assertFalse(store.export()['records']['claims'])
            approve(store)
            claims=store.export()['records']['claims']
            self.assertTrue(any(c['statement']==observation['statement'] for c in claims))
            self.assertFalse(any(c['statement']==experimental['statement'] for c in claims))

    def test_missing_remote_default_is_not_guessed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);store=initialized(root)
            self.assertEqual(disc.automatic_scan(store)['reason'],'primary-branch-unavailable')
            self.assertFalse(store.status()['queue'])

    def test_uninitialized_project_is_not_implicitly_created(self):
        from knowledge.core.store import Store
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);store=Store(root)
            self.assertEqual(disc.automatic_scan(store)['reason'],'knowledge-store-absent')
            self.assertFalse(store.path.exists())
