"""Transport, migration and pure server regressions; real SQL is opt-in below."""
import json
import os
import sqlite3
import tempfile
import threading
import unittest
import urllib.request
import urllib.error
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fixtures import fixture, git, initialized, legacy_addition, addition, approve
from knowledge.core.record_schema import empty
from knowledge.core.util import KnowledgeError, canonical_json
from knowledge.server.domain import context, merged_records, proposal_records, bounded_text
from knowledge.server.discovery import scan
from knowledge.server.http import Server, dispatch
from knowledge.server.migrate import snapshot, read_records, manifest, archive_rows, migrate
from knowledge.server.mssql import SqlServer


class DomainTests(unittest.TestCase):
    def test_remote_cannot_confirm_and_does_not_upgrade_historical_fact(self):
        records=legacy_addition()['records']
        with self.assertRaisesRegex(KnowledgeError,'server-source-verification-required'):
            proposal_records(records)
        result=context(records,{'task':'Synthetic basket'},12)
        self.assertEqual(result['claims'][0]['status'],'NEEDS_HUMAN_CONFIRMATION')
        self.assertEqual(records['claims'][0]['status'],'CONFIRMED')
        self.assertTrue(result['partial'])
        self.assertEqual(result['generation'],12)

    def test_partial_patch_validates_against_existing_graph(self):
        records=legacy_addition(status='INFERRED')['records']
        patch=empty()
        patch['claims']=[dict(records['claims'][0],statement='Changed synthetic basket.')]
        states={r['id']:{'lifecycle':'active','successor':None} for group in records for r in records[group]}
        proposal_records(patch)
        self.assertEqual(merged_records(records,patch,states)['claims'],patch['claims'])
        patch['claims'][0]['evidence']=['missing']
        with self.assertRaises(KnowledgeError):
            merged_records(records,patch,states)

    def test_source_record_cannot_be_overwritten_by_remote_proposal(self):
        records=legacy_addition(status='INFERRED')['records']
        states={r['id']:{'lifecycle':'active','successor':None} for group in records for r in records[group]}
        patch=empty()
        patch['evidence']=[dict(records['evidence'][0],description='Forged')]
        with self.assertRaisesRegex(KnowledgeError,'verified-or-source'):
            merged_records(records,patch,states)

    def test_multiline_task_and_rule(self):
        self.assertEqual(bounded_text('Always use\nthis rule',4000,multiline=True),'Always use\nthis rule')
        with self.assertRaises(KnowledgeError):bounded_text('invalid\nidentifier')
        records=legacy_addition()['records']
        self.assertTrue(context(records,{'task':'  Synthetic\n basket  '},1)['claims'])

    def test_bounds_utf16_and_byte_budget(self):
        with self.assertRaises(KnowledgeError):
            bounded_text('😀'*65,128)
        record=legacy_addition(statement='Synthetic '+'X'*5000)['records']
        self.assertLessEqual(len(canonical_json(context(record,{'task':'Synthetic','max_bytes':1024},1)).encode()),1024)


class MigrationTests(unittest.TestCase):
    def test_real_legacy_store_lifecycle_and_non_destructive_preview(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            fixture(root)
            store=initialized(root)
            store.submit(addition())
            approve(store)
            path=root/'.knowledge/store.sqlite3'
            with snapshot(path) as db:
                identity=db.execute("SELECT value FROM metadata WHERE key='project'").fetchone()[0]
                records,states=read_records(db,identity)
                self.assertEqual(len(records['claims']),1)
                self.assertEqual(states['synthetic.rule']['lifecycle'],'active')
                expected=manifest(archive_rows(db))
                with self.assertRaisesRegex(KnowledgeError,'legacy-project-mismatch'):
                    read_records(db,'wrong')
            original=path.read_bytes()
            result=migrate(None,path,identity,'project','',False)
            self.assertEqual((result['archive_rows'],result['digest']),expected)
            self.assertFalse(result['applied'])
            self.assertEqual(path.read_bytes(),original)

    def test_archive_preserves_blob_and_duplicates(self):
        with sqlite3.connect(':memory:') as db:
            db.execute('CREATE TABLE raw(value BLOB)')
            db.executemany('INSERT INTO raw VALUES(?)',[(b'\x00\xff',),(b'\x00\xff',)])
            rows=list(archive_rows(db))
            self.assertEqual([json.loads(p) for t,_,p in rows if t=='raw'],[[{'blob_base64':'AP8='}]]*2)


class DiscoveryTests(unittest.TestCase):
    def test_incremental_checkout_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            fixture(root)
            ref='refs/remotes/origin/main'
            git(root,'update-ref',ref,'HEAD')
            config={'root':str(root),'ref':ref}
            metadata,rows=scan(config,None,{})
            self.assertTrue(any(obs for _,obs in rows.values()))
            previous=dict(metadata,files={p:v[0] for p,v in rows.items()})
            metadata2,rows2=scan(config,previous,rows)
            self.assertEqual(metadata2['changed_count'],0)
            self.assertEqual(rows,rows2)
            (root/'Core/ExternalManagement.cs').write_text('public class Changed {}\n')
            metadata3,_=scan(config,previous,rows)
            self.assertEqual(metadata3['identity'],metadata2['identity'])


class TransportTests(unittest.TestCase):
    class Fake:
        def execute(self,token,project,action,request):
            if token!='secret':
                raise KnowledgeError('unauthorized')
            return {'ok':True,'project':project,'action':action}

    def test_dispatch_rejects_duplicate_keys(self):
        with self.assertRaisesRegex(KnowledgeError,'duplicate-json-key'):
            dispatch(self.Fake(),'Bearer secret',b'{"project":"a","project":"b","action":"status","request":{}}')

    def test_http_concurrent_requests_and_auth(self):
        with Server(('127.0.0.1',0),self.Fake(),metrics_token='metrics') as server:
            thread=threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                url=f'http://127.0.0.1:{server.server_port}'
                def call(i,token='secret'):
                    body=canonical_json({'project':f'p{i}','action':'status','request':{}}).encode()
                    req=urllib.request.Request(url+'/v1/rpc',body,{'Content-Type':'application/json','Authorization':'Bearer '+token})
                    with urllib.request.urlopen(req,timeout=5) as result:
                        return json.load(result)
                with ThreadPoolExecutor(max_workers=8) as pool:
                    self.assertEqual([r['project'] for r in pool.map(call,range(24))],[f'p{i}' for i in range(24)])
                with self.assertRaises(urllib.error.HTTPError) as error:
                    call(0,'wrong')
                self.assertEqual(error.exception.code,401)
                request=urllib.request.Request(url+'/metrics',headers={'Authorization':'Bearer metrics'})
                with urllib.request.urlopen(request) as response:
                    self.assertIn(b'knowledge_http_requests_total{status="200"} 24',response.read())
            finally:
                server.shutdown()
                thread.join()


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'), 'requires explicitly configured disposable SQL Server database')
class SqlIntegrationTests(unittest.TestCase):
    def test_concurrency_isolation_review_queue_migration(self):
        db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL'])
        db.install()
        suffix=uuid.uuid4().hex
        org='org-'+suffix
        project='project-'+suffix
        other='other-'+suffix
        author=db.provision(org,project,'author-'+suffix,'contributor')
        reviewer=db.provision(org,project,'reviewer-'+suffix,'reviewer')
        admin=db.provision(org,project,'admin-'+suffix,'admin',organization_admin=True)
        outsider=db.provision(org,other,'outsider-'+suffix,'reader')
        with self.assertRaisesRegex(KnowledgeError,'forbidden'):
            db.execute(outsider,project,'status',{})
        def submit(i):
            return db.execute(author,project,'submit',{'expected_generation':0,'records':legacy_addition('synthetic.'+str(i),status='INFERRED')['records']})['id']
        with ThreadPoolExecutor(max_workers=4) as pool:
            ids=list(pool.map(submit,range(12)))
        def review(identifier):
            try:return db.execute(reviewer,project,'review',{'id':identifier,'decision':'approved'})['state']
            except KnowledgeError as exc:return exc.code
        def read(_):
            return db.execute(author,project,'context',{'task':'synthetic basket'})['ok']
        with ThreadPoolExecutor(max_workers=8) as pool:
            writes=[pool.submit(review,i) for i in ids]
            reads=[pool.submit(read,i) for i in range(40)]
            decisions=[f.result() for f in writes]
            self.assertTrue(all(f.result() for f in reads))
        self.assertEqual(decisions.count('approved'),1)
        self.assertEqual(decisions.count('generation-conflict'),11)
        self.assertEqual(db.execute(author,project,'status',{})['generation'],1)
        with self.assertRaisesRegex(KnowledgeError,'memory-secret-denied'):
            db.execute(author,project,'add_rule',{'scope':'personal','statement':'password=synthetic-test'})
        with self.assertRaisesRegex(KnowledgeError,'memory-secret-denied'):
            db.execute(author,project,'enqueue',{'kind':'personal-rule','key':'secret-test','statement':'password=synthetic-test'})
        db.execute(admin,project,'add_rule',{'scope':'organization','statement':'Organization test rule'})
        self.assertEqual(len(db.execute(outsider,other,'rules',{})['rules']),1)
        def enqueue(i):
            return db.execute(author,project,'enqueue',{'kind':'personal-rule','key':'same','statement':'Private test rule'})['id']
        with ThreadPoolExecutor(max_workers=4) as pool:
            self.assertEqual(len(set(pool.map(enqueue,range(20)))),1)
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda _:db.work_once(),range(8)))
        self.assertEqual(len(db.execute(author,project,'rules',{})['rules']),2)
        self.assertEqual(len(db.execute(reviewer,project,'rules',{})['rules']),1)
        db.revoke(author)
        with self.assertRaisesRegex(KnowledgeError,'unauthorized'):
            db.execute(author,project,'status',{})
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            fixture(root)
            store=initialized(root)
            store.submit(addition())
            approve(store)
            path=root/'.knowledge/store.sqlite3'
            with snapshot(path) as source:
                identity=source.execute("SELECT value FROM metadata WHERE key='project'").fetchone()[0]
            target='migration-'+suffix
            migration_admin=db.provision(org,target,'migration-admin-'+suffix,'admin')
            preview=migrate(None,path,identity,target,'',False)
            with self.assertRaisesRegex(KnowledgeError,'migration-project-not-bound'):
                migrate(db,path,identity,target,migration_admin,True,preview['digest'])
            db.bind_migration(target,identity,migration_admin)
            first=migrate(db,path,identity,target,migration_admin,True,preview['digest'])
            self.assertTrue(first['applied'])
            self.assertTrue(migrate(db,path,identity,target,migration_admin,True,preview['digest'])['duplicate'])
            self.assertEqual(db.execute(migration_admin,target,'status',{})['records'],2)

    def test_real_source_refresh_confirmation_and_load(self):
        import time
        db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);db.install();db.check_schema()
        suffix=uuid.uuid4().hex;org='org-'+suffix;project='source-'+suffix
        author=db.provision(org,project,'author-'+suffix,'contributor')
        reviewer=db.provision(org,project,'reviewer-'+suffix,'reviewer')
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);ref='refs/remotes/origin/main';git(root,'update-ref',ref,'HEAD')
            configs={project:{'root':str(root),'ref':ref}}
            db.execute(author,project,'enqueue',{'kind':'refresh-source','key':'refresh'})
            self.assertTrue(db.source_work_once(configs))
            status=db.execute(author,project,'source_status',{})
            self.assertEqual(status['state'],'captured')
            # Use an actual indexed .NET source path.
            with db.transaction() as c:
                pid,_,_,_=db.authorize(c,author,project,'reader',False)
                paths=c.execute("SELECT path,payload FROM kn.source_files WHERE project_id=?",pid).fetchall()
            from knowledge.core.util import loads
            path,entry=next((path,loads(raw)) for path,raw in paths if path.endswith('.cs') and loads(raw).get('hash'))
            records=legacy_addition('reviewed.source','Synthetic reviewed fact',status='INFERRED')['records']
            proof=records['evidence'][0];proof.update(source=path,location=path+'#L1',content_hash=entry['hash'])
            proposal=db.execute(author,project,'submit',{'expected_generation':0,'records':records})['id']
            with self.assertRaisesRegex(KnowledgeError,'source-snapshot-conflict'):
                db.execute(reviewer,project,'review',{'id':proposal,'decision':'approved','confirm_source':True,'source_revision':'bad','source_identity':status['identity']})
            db.execute(reviewer,project,'review',{'id':proposal,'decision':'approved','confirm_source':True,'source_revision':status['revision'],'source_identity':status['identity']})
            self.assertEqual(db.execute(author,project,'context',{'task':'synthetic reviewed','include_unconfirmed':False})['claims'][0]['status'],'CONFIRMED')
            db.execute(author,project,'enqueue',{'kind':'refresh-source','key':'refresh-2'})
            self.assertTrue(db.source_work_once(configs))
            self.assertEqual(db.execute(author,project,'source_status',{})['identity'],status['identity'])
            # New source revision invalidates verification without deleting history.
            (root/path).write_text('// changed\n',encoding='utf-8')
            git(root,'add','--',path);git(root,'commit','-m','source changed');git(root,'update-ref',ref,'HEAD')
            db.execute(author,project,'enqueue',{'kind':'refresh-source','key':'refresh-3'})
            self.assertTrue(db.source_work_once(configs))
            self.assertEqual(db.execute(author,project,'context',{'task':'synthetic reviewed'})['claims'][0]['status'],'NEEDS_HUMAN_CONFIRMATION')
            self.assertEqual(db.execute(author,project,'context',{'task':'synthetic reviewed','include_unconfirmed':False})['result'],'no-match')
            tokens=[author,reviewer]+[db.provision(org,project,'reader-'+suffix+'-'+str(i),'reader') for i in range(18)]
            for workers in (1,5,10,20):
                def query(i):
                    started=time.perf_counter()
                    result=db.execute(tokens[i%workers],project,'context',{'task':'synthetic reviewed'})
                    self.assertTrue(result['claims'])
                    return (time.perf_counter()-started)*1000
                with ThreadPoolExecutor(max_workers=workers) as pool:
                    timings=sorted(pool.map(query,range(40)))
                print(f'MSSQL load workers={workers} requests={len(timings)} p95_ms={timings[37]:.2f}')

    def test_large_project_index_and_multiuser_load(self):
        import time
        from knowledge.core.record_schema import validate_records
        db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);db.install()
        suffix=uuid.uuid4().hex;org='org-'+suffix;project='large-'+suffix
        admin=db.provision(org,project,'admin-'+suffix,'admin')
        records=empty()
        for i in range(7500):
            value=legacy_addition('scale.'+str(i),'Synthetic Identifier'+str(i),status='INFERRED')['records']
            for group in records:records[group].extend(value[group])
        validate_records(records)
        states={r['id']:{'lifecycle':'active','successor':None} for group in records for r in records[group]}
        # Trusted fixture initialization on the disposable database.
        with db.transaction() as c:
            pid,_,generation,actor=db.authorize(c,admin,project,'admin',True)
            db.publish(c,pid,actor,generation,empty(),records,states)
        self.assertEqual(db.execute(admin,project,'status',{})['records'],15000)
        tokens=[admin]+[db.provision(org,project,'load-'+suffix+'-'+str(i),'reader') for i in range(19)]
        for workers in (1,5,10,20):
            def query(i):
                started=time.perf_counter()
                result=db.execute(tokens[i%workers],project,'context',{'task':'Identifier7333'})
                self.assertEqual([r['id'] for r in result['claims']],['scale.7333'])
                return (time.perf_counter()-started)*1000
            with ThreadPoolExecutor(max_workers=workers) as pool:
                timings=sorted(pool.map(query,range(40)))
            print(f'MSSQL large project records=15000 workers={workers} p95_ms={timings[37]:.2f}')
