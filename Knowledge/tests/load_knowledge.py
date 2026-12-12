"""Opt-in load and implementation-performance regressions; excluded from functional discovery."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from knowledge.core import confluence as cf, confluence_sync as sync, discovery
from fixtures import addition,initialized
from confluence_fixtures import document


class KnowledgeLoadTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.s=initialized(Path(self.tmp.name))

    def register(self,**kw):return cf.register(self.s,document(**kw))['source']

    def test_thousand_page_metadata_inventory_is_paged_without_git_or_bodies(self):
        with patch.object(discovery,'inventory',side_effect=AssertionError('no Git scan')):
            for index in range(1000):
                value=document(page=str(index));metadata={k:value[k] for k in ('instance','page_id','version','title','url')}
                self.assertEqual(sync.observe(self.s,metadata)['action'],'FETCH_CONTENT')
        result=cf.dispatch(self.s,'inventory',{'limit':20,'max_bytes':16000})
        self.assertEqual(len(result['rows']),20)
        with self.s.connection() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM confluence_pages').fetchone()[0],1000)
            self.assertEqual(db.execute('SELECT count(*) FROM confluence_blobs').fetchone()[0],0)

    def test_large_body_cache_is_bounded(self):
        a=self.register(content='a'*5000000);b=self.register(page='102',content='b'*5000000)
        with self.s.connection() as db:
            cf.snapshot(db,a['snapshot']);cf.snapshot(db,b['snapshot'])
            from knowledge.core.sqlite_snapshot import view
            cache=view(db,'confluence-body-lru',lambda:None);self.assertLessEqual(cache['bytes'],8*1024*1024)

    def test_transaction_reuses_schema_and_candidate_validation(self):
        from knowledge.core import store
        self.s.submit(addition())
        with store.validation_schemas():
            store.shape(store.empty())
            with patch.object(store.validation,'check_schema',side_effect=AssertionError('schema revalidated')):
                store.validate_records(store.empty())
                store.shape(store.empty())
        self.assertTrue(self.s.prepare()['ok'])
        with patch.object(store,'candidate',wraps=store.candidate) as validate:
            with self.s.connection():pass
        self.assertEqual(validate.call_count,1)

    def test_scan_worker_does_not_start_python_children(self):
        import contextlib,io,subprocess
        from knowledge.core import auto_init
        root=self.s.project.root
        for i in range(3):(root/f'Type{i}.cs').write_text(f'class Type{i} {{ }}')
        with tempfile.TemporaryDirectory() as output, contextlib.redirect_stdout(io.StringIO()):
            with patch.object(subprocess,'Popen',wraps=subprocess.Popen) as children:
                self.assertEqual(auto_init.run(root,Path(output),max_files=1),0)
            self.assertTrue(all(Path(call.args[0][0]).stem.casefold()=='git' for call in children.call_args_list))
            result=auto_init.read_json(Path(output)/'last-result.json')
            self.assertEqual(len(result['observations']),3)

    def test_runtime_release_reuses_hash_until_files_change(self):
        from knowledge.core import project_commands
        with tempfile.TemporaryDirectory() as tmp:
            source=Path(tmp)/'knowledge/core/project_commands.py';source.parent.mkdir(parents=True)
            source.write_text('initial source',encoding='utf-8')
            with patch.object(project_commands,'__file__',str(source)):
                first=project_commands.runtime_release()
                with patch.object(Path,'read_bytes',side_effect=AssertionError('unchanged source reread')):
                    self.assertEqual(project_commands.runtime_release(),first)
                source.write_text('updated source with new length',encoding='utf-8')
                self.assertNotEqual(project_commands.runtime_release(),first)

    def test_context_avoids_source_walk_when_no_active_discovery_claim_exists(self):
        import hashlib
        from fixtures import approve
        from knowledge.core import lifecycle
        root=self.s.project.root
        with patch.object(discovery,'analysis_scope',side_effect=AssertionError('unexpected full source walk')):
            self.assertFalse(self.s.context('empty')['claims'])
            source=root/'Fixture.cs';source.write_bytes(b'Synthetic basket preserves quantities.\n')
            value=addition();value['operations'][1]['payload']['content_hash']='sha256:'+hashlib.sha256(source.read_bytes()).hexdigest()
            self.s.submit(value);approve(self.s)
            self.assertEqual([c['id'] for c in self.s.context('synthetic.rule')['claims']],['synthetic.rule'])
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);(root/'A.cs').write_text('public class Target {}\n')
            s=initialized(root);discovery.scan(s,max_files=100);approve(s)
            current=s.export()['records']['claims'];self.assertTrue(current)
            s.submit(lifecycle.batch([lifecycle.op('retire','claims',c['id'],1) for c in current],'retire discovery scope'))
            approve(s)
            with patch.object(discovery,'analysis_scope',side_effect=AssertionError('retired-only scope')):
                self.assertFalse(s.context('Target')['claims'])
