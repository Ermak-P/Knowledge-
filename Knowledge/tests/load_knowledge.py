"""Opt-in load and implementation-performance regressions; excluded from functional discovery."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from knowledge.core import confluence as cf, confluence_sync as sync, discovery
from knowledge.core import discovery_freshness, discovery_source
from fixtures import addition,initialized
from confluence_fixtures import document


class KnowledgeLoadTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.s=initialized(Path(self.tmp.name))

    def register(self,**kw):return cf.register(self.s,document(**kw))['source']

    def test_thousand_page_metadata_inventory_is_paged_without_git_or_bodies(self):
        with patch.object(discovery_source, 'inventory',side_effect=AssertionError('no Git scan')):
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
        from fixtures import approve
        import time
        for i in range(10):
            self.s.submit(addition('synthetic.load'+str(i),'Independent load assertion '+str(i)))
        approve(self.s)
        statements=[];trace=store.Connection._trace
        def observed(connection,sql):
            statements.append(sql);trace(connection,sql)
        start=time.perf_counter()
        with patch.object(store.Connection,'_trace',observed):
            self.assertTrue(self.s.validate()['ok'])
        elapsed=time.perf_counter()-start
        revision_reads=[sql for sql in statements if 'SELECT' in sql.upper() and 'FROM REVISIONS' in sql.upper()]
        self.assertTrue(revision_reads)
        self.assertFalse(any('WHERE ID=' in sql.upper() for sql in revision_reads),revision_reads)
        print(f'Validated historical revisions in {elapsed:.3f}s; {len(statements)} SQL statements, {len(revision_reads)} revision reads')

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
        with patch.object(discovery_freshness, 'analysis_scope',side_effect=AssertionError('unexpected full source walk')):
            self.assertFalse(self.s.context('empty')['claims'])
            source=root/'Fixture.cs';source.write_bytes(b'Synthetic basket preserves quantities.\n')
            value=addition();value['operations'][1]['payload']['content_hash']='sha256:'+hashlib.sha256(source.read_bytes()).hexdigest()
            self.s.submit(value);approve(self.s)
            self.assertEqual([c['id'] for c in self.s.context('synthetic.rule')['claims']],['synthetic.rule'])
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);(root/'A.cs').write_text('public class Target {}\n')
            (root/'B.cs').write_text('public class Additional {}\n')
            s=initialized(root);discovery.scan(s,max_files=100);approve(s)
            current=s.export()['records']['claims'];self.assertEqual(len(current),2)
            from knowledge.core import persistence_identity
            with patch.object(persistence_identity,'CanonicalIndex',wraps=persistence_identity.CanonicalIndex) as index:
                result=s.context('Target')
            self.assertTrue(any('Target' in c['statement'] for c in result['claims']))
            self.assertEqual(index.call_count,1)
            s.submit(lifecycle.batch([lifecycle.op('retire','claims',c['id'],1) for c in current],'retire discovery scope'))
            approve(s)
            with patch.object(discovery_freshness, 'analysis_scope',side_effect=AssertionError('retired-only scope')):
                self.assertFalse(s.context('Target')['claims'])

    def test_discovery_cache_reuses_extraction_after_legacy_cache_rebuild(self):
        from fixtures import git
        root=self.s.project.root
        (root/'A.cs').write_text('class A {}');(root/'B.cs').write_text('class B {}')
        (root/'.gitignore').write_text('.knowledge/\n.knowledge-control.lock\n')
        git(root,'init');git(root,'config','user.name','Synthetic');git(root,'config','user.email','fixture@example.invalid')
        git(root,'add','.');git(root,'commit','-m','cache fixture');base=git(root,'rev-parse','HEAD')
        original=discovery.scan(self.s);self.assertTrue(original['complete'])
        with patch.object(discovery_source, 'extract',wraps=discovery_source.extract) as extracts:
            cached=discovery.scan(self.s,base=base,head='HEAD',incremental=True)
            self.assertTrue(cached['identity_verification']['complete'])
            self.assertEqual(extracts.call_count,0)
            with self.s.connection(True) as db:db.execute('DROP TABLE discovery_file_cache')
            recovered=discovery.scan(self.s,base=base,head='HEAD',incremental=True)
            self.assertEqual(recovered['identity_verification']['cached_files'],2)
            self.assertTrue(recovered['identity_verification']['complete'])
            self.assertEqual(extracts.call_count,0)


class LargeIdentityMigration(unittest.TestCase):
    def test_streaming_source_over_128_mib(self):
        import shutil,sqlite3
        from contextlib import closing
        from knowledge.core import identity_migration as im
        from knowledge.core.util import canonical_json
        from knowledge.core.store import Store
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp).resolve();root=base/'original';root.mkdir();store=initialized(root)
            payload=canonical_json({'event':'synthetic-history','body':'x'*(1024*1024)})
            with closing(sqlite3.connect(store.path)) as db,db:
                db.executemany('INSERT INTO history(payload) VALUES (?)',((payload,) for _ in range(130)))
            self.assertGreater(store.path.stat().st_size,128*1024*1024)
            moved=base/'moved';shutil.copytree(root,moved)
            original=Path.read_bytes
            def bounded(path):
                if path.stat().st_size>16*1024*1024:raise AssertionError('whole-file read of large database')
                return original(path)
            with patch.object(Path,'read_bytes',bounded):
                preview=im.preview(moved,store.project.identity,base/'migration')
                report=im.apply(moved,preview['preview'],preview['fingerprint'])
                self.assertEqual(report['state'],'COMPLETED')
                with Store(moved).connection() as db:
                    self.assertEqual(db.execute('SELECT count(*) FROM history').fetchone()[0],130)
                    self.assertEqual(im.validate_archive(db)['tables']['history']['count'],130)
                self.assertEqual(im.history(moved,'history',cursor=129,limit=1)['total'],130)
