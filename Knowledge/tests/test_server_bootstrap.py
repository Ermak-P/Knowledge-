"""One-command fresh schema, enrollment, source and semantic initialization."""
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from importlib.resources import files
from pathlib import Path
from unittest.mock import Mock, patch
from knowledge.shared.util import canonical_json, KnowledgeError
from knowledge.server.http import dispatch
from knowledge.server.mssql import SqlServer
from knowledge.server import background
from server_fixtures import fixture, git

INIT_TOKEN='synthetic-bootstrap-token-0123456789'
MEMBER_TOKEN='synthetic-member-token-0123456789012345'


def body(action='initialize',project='test',request=None):
    return canonical_json({'project':project,'action':action,'request':request or {}}).encode()


class BootstrapContract(unittest.TestCase):
    def test_operator_only_enrollment_and_status_never_uses_bootstrap_token(self):
        storage=Mock()
        config={'test':{'root':'trusted-root','ref':'refs/remotes/origin/main','bootstrap':{'organization':'org','principal':'principal'}}}
        with patch('knowledge.server.initialization.start',return_value={'ok':True,'state':'pending'}) as start:
            dispatch(storage,'Bearer '+INIT_TOKEN,body(request={'member_token':MEMBER_TOKEN}),INIT_TOKEN,config)
            start.assert_called_once_with(storage,INIT_TOKEN,'test',config,bootstrap=True,member_token=MEMBER_TOKEN)
            start.reset_mock()
            dispatch(storage,'Bearer '+MEMBER_TOKEN,body(),INIT_TOKEN,config)
            start.assert_called_once_with(storage,MEMBER_TOKEN,'test',config)
            with self.assertRaisesRegex(KnowledgeError,'forbidden'):
                dispatch(storage,'Bearer wrong',body(request={'member_token':MEMBER_TOKEN}),INIT_TOKEN,config)
            with self.assertRaisesRegex(KnowledgeError,'forbidden'):
                dispatch(storage,'Bearer '+INIT_TOKEN,body('initialize_status'),INIT_TOKEN,config)
            with self.assertRaisesRegex(KnowledgeError,'forbidden'):
                dispatch(storage,'Bearer '+INIT_TOKEN,body('status'),INIT_TOKEN,config)
        storage.initialize.assert_not_called()
        storage.execute.assert_not_called()

    def test_unmapped_workspace_never_creates_schema(self):
        storage=Mock()
        with self.assertRaisesRegex(KnowledgeError,'project-source-not-configured'):
            dispatch(storage,'Bearer '+INIT_TOKEN,body(request={'member_token':MEMBER_TOKEN}),INIT_TOKEN,{})
        storage.initialize.assert_not_called()

    def test_same_token_and_unconfigured_enrollment_rejected(self):
        storage=Mock()
        c={'test':{'root':'trusted','ref':'refs/remotes/origin/main'}}
        with self.assertRaisesRegex(KnowledgeError,'project-bootstrap-not-configured'):
            dispatch(storage,'Bearer '+INIT_TOKEN,body(request={'member_token':MEMBER_TOKEN}),INIT_TOKEN,c)
        c['test']['bootstrap']={'organization':'org','principal':'principal'}
        with self.assertRaisesRegex(KnowledgeError,'invalid-bootstrap-member-token'):
            dispatch(storage,'Bearer '+INIT_TOKEN,body(request={'member_token':INIT_TOKEN}),INIT_TOKEN,c)
        storage.initialize.assert_not_called()

    def test_schema_is_direct_and_does_not_create_database(self):
        ddl=files('knowledge.server').joinpath('schema.sql').read_text().upper()
        for forbidden in ('CREATE DATABASE','ALTER TABLE','DROP TABLE','LEGACY_ROWS','MIGRATION_BINDINGS'):
            self.assertNotIn(forbidden,ddl)
        self.assertIn('CREATE TABLE KN.TEST_CASES',ddl)


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL_INIT') and os.environ.get('KNOWLEDGE_ROSLYN_ANALYZER'),
                     'requires disposable empty SQL Server and real Roslyn')
class BootstrapSql(unittest.TestCase):
    def test_empty_database_populates_project_and_is_repeatable(self):
        dsn=os.environ['KNOWLEDGE_TEST_MSSQL_INIT']
        db=SqlServer(dsn)
        with self.assertRaisesRegex(KnowledgeError,'knowledge-schema-not-initialized'):
            db.check_schema()
        # This DSN is reserved for a disposable database. Reject low
        # compatibility before creating any objects, then restore the setting.
        conn=db.connect(dsn,autocommit=True)
        try:
            # Reused ODBC sessions can retain implicit transaction settings.
            conn.autocommit=True
            conn.execute('SET IMPLICIT_TRANSACTIONS OFF; IF @@TRANCOUNT>0 ROLLBACK TRANSACTION;')
            level=conn.execute('SELECT compatibility_level FROM sys.databases WHERE database_id=DB_ID()').fetchall()[0][0]
            conn.execute('ALTER DATABASE CURRENT SET COMPATIBILITY_LEVEL=120')
            try:
                with self.assertRaisesRegex(KnowledgeError,'sql-compatibility-level-below-130'):
                    db.initialize()
                self.assertIsNone(conn.execute("SELECT OBJECT_ID('kn.schema_version','U')").fetchone()[0])
            finally:
                conn.execute('ALTER DATABASE CURRENT SET COMPATIBILITY_LEVEL='+str(int(level)))
        finally:
            conn.close()
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root)
            (root/'Core/ExternalManagement.cs').write_text('namespace Demo; public interface IService { int Run(); } public class Service : IService { public int Run()=>1; } public class Consumer { public int Call(IService service)=>service.Run(); }\n',encoding='utf-8')
            (root/'Pilot.slnx').write_text('<Solution><Project Path="Core/Core.csproj" /></Solution>',encoding='utf-8')
            git(root,'add','.');git(root,'commit','-m','semantic')
            ref='refs/remotes/origin/main';git(root,'update-ref',ref,'HEAD')
            config={'root':str(root),'ref':ref,'semantic':{'solution':'Pilot.slnx','analyzer':os.environ['KNOWLEDGE_ROSLYN_ANALYZER']},
                    'bootstrap':{'organization':'init-org','principal':'init-admin'}}
            configs={'test':config}
            def call(action='initialize',request=None,token=MEMBER_TOKEN,project='test'):
                return dispatch(db,'Bearer '+token,body(action,project,request),INIT_TOKEN,configs)
            def poll(result,project='test'):
                return call('initialize_status',{'stage':result['stage'],'job':result['job']},project=project)
            def start(_):
                return dispatch(SqlServer(dsn),'Bearer '+INIT_TOKEN,body(request={'member_token':MEMBER_TOKEN}),INIT_TOKEN,configs)
            with ThreadPoolExecutor(max_workers=4) as pool:
                results=list(pool.map(start,range(4)))
            self.assertTrue(all(r['state']=='pending' and r['stage']=='source' for r in results))
            self.assertEqual(len({r['job'] for r in results}),1)
            first=results[0]
            self.assertEqual(poll(first)['state'],'pending')
            with self.assertRaisesRegex(KnowledgeError,'unauthorized'):
                call(token='bad',project='unmapped')
            with self.assertRaisesRegex(KnowledgeError,'forbidden'):
                call(project='unmapped')
            with self.assertRaisesRegex(KnowledgeError,'initialization-job-not-found'):
                call('initialize_status',{'stage':'source','job':'f'*64})
            with self.assertRaisesRegex(KnowledgeError,'unauthorized'):
                call('initialize_status',{'stage':'source','job':first['job']},token='bad')
            self.assertTrue(db.source_work_once(configs))
            semantic=poll(first)
            self.assertEqual((semantic['stage'],semantic['state']),('semantic','pending'))
            self.assertTrue(background.run_once(db,configs))
            ready=poll(semantic)
            self.assertEqual(ready['state'],'ready',ready)
            self.assertEqual(ready['schema'],9)
            self.assertGreater(ready['files'],0);self.assertGreater(ready['observations'],0)
            self.assertGreater(ready['semantic']['symbols'],0);self.assertGreater(ready['semantic']['relationships'],0)
            self.assertTrue(db.execute(MEMBER_TOKEN,'test','source_context',{'task':'Consumer'})['observations'])
            retrieved=db.execute(MEMBER_TOKEN,'test','context',{'task':'Consumer'})
            self.assertEqual(retrieved['result'],'source-match')
            self.assertTrue(retrieved['source_observations'])
            self.assertEqual(retrieved['claims'],[])
            self.assertEqual(db.execute(MEMBER_TOKEN,'test','context',{'task':'Consumer','include_unconfirmed':False})['result'],'no-match')
            self.assertEqual(db.execute(MEMBER_TOKEN,'test','symbols',{'query':'Run'})['result'],'matches')
            def counts():
                with db.transaction() as c:
                    return [c.execute('SELECT COUNT_BIG(*) FROM kn.'+table).fetchone()[0] for table in
                            ('projects','memberships','tokens','jobs','source_files','source_observations','semantic_nodes','semantic_edges','semantic_node_ids','semantic_graph_summary','review_details')]
            before=counts()
            self.assertEqual(call(),ready)
            self.assertEqual(call(request={'member_token':MEMBER_TOKEN},token=INIT_TOKEN),ready)
            self.assertEqual(counts(),before)
            # A completed job from an earlier build configuration must not
            # fail or report ready for the newly requested graph.
            config['semantic']['configuration']='Release'
            pending=poll(semantic)
            self.assertEqual((pending['stage'],pending['state']),('semantic','pending'))
            resumed=SqlServer(dsn);resumed.check_schema()
            self.assertTrue(background.run_once(resumed,configs))
            release=poll(pending)
            self.assertEqual(release['state'],'ready',release)
            self.assertEqual(release['semantic']['configuration'],'Release')
            # Advance the trusted ref; reuse an old completion receipt to
            # verify that this starts a fresh source stage, then semantic stage.
            (root/'Core/ExternalManagement.cs').write_text('namespace Demo; public class Service { public int Changed()=>2; }',encoding='utf-8')
            git(root,'add','.');git(root,'commit','-m','advance');git(root,'update-ref',ref,'HEAD')
            refreshed=poll(pending)
            self.assertEqual(refreshed['stage'],'source')
            self.assertTrue(resumed.source_work_once(configs))
            refreshed=poll(refreshed)
            self.assertEqual(refreshed['stage'],'semantic')
            self.assertTrue(background.run_once(resumed,configs))
            latest=poll(refreshed)
            self.assertEqual(latest['state'],'ready',latest)
            self.assertNotEqual(latest['revision'],ready['revision'])
            self.assertEqual(call(),latest)
            # New project in same shared DB, same principal/token, no separate
            # provision or manual update; a .NET project cannot silently skip Roslyn.
            configs['second']={k:v for k,v in config.items() if k!='semantic'}
            second=call(request={'member_token':MEMBER_TOKEN},token=INIT_TOKEN,project='second')
            self.assertTrue(db.source_work_once(configs))
            with self.assertRaisesRegex(KnowledgeError,'semantic-not-configured'):
                poll(second,'second')
            configs['second']=config
            second=call(project='second')
            self.assertEqual(second['stage'],'semantic')
            self.assertTrue(background.run_once(db,configs))
            self.assertEqual(poll(second,'second')['state'],'ready')
            with db.transaction() as c:
                self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.projects').fetchone()[0],2)
                self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.tokens').fetchone()[0],1)
                self.assertEqual(c.execute("SELECT COUNT(*) FROM sys.tables WHERE schema_id=SCHEMA_ID('kn')").fetchone()[0],46)
                self.assertEqual(c.execute("SELECT COUNT(*) FROM sys.views WHERE schema_id=SCHEMA_ID('kn')").fetchone()[0],3)
            configs['foreign']={**config,'bootstrap':{'organization':'init-org','principal':'other'}}
            with self.assertRaisesRegex(KnowledgeError,'bootstrap-member-token-owner-mismatch'):
                call(request={'member_token':MEMBER_TOKEN},token=INIT_TOKEN,project='foreign')
            # Ordinary members cannot enroll a project, and bootstrap must not
            # revive a revoked token or auto-upgrade old schema.
            db.revoke(MEMBER_TOKEN)
            with self.assertRaisesRegex(KnowledgeError,'bootstrap-member-token-inactive'):
                call(request={'member_token':MEMBER_TOKEN},token=INIT_TOKEN)
            with db.transaction() as c:c.execute('UPDATE kn.schema_version SET version=8')
            with self.assertRaisesRegex(KnowledgeError,'unsupported-server-schema'):
                start(0)
            with self.assertRaisesRegex(KnowledgeError,'unsupported-server-schema'):
                SqlServer(dsn).execute(MEMBER_TOKEN,'test','status',{})
            with db.transaction() as c:
                self.assertEqual(c.execute('SELECT version FROM kn.schema_version').fetchone()[0],8)
                self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.projects').fetchone()[0],2)


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL') and os.environ.get('KNOWLEDGE_ROSLYN_ANALYZER'),
                     'requires disposable SQL Server and real Roslyn')
class ServiceInitializationSql(unittest.TestCase):
    def test_serve_starts_worker_and_init_becomes_ready_over_http(self):
        import json
        import socket
        import subprocess
        import sys
        import time
        import urllib.request
        import uuid
        dsn=os.environ['KNOWLEDGE_TEST_MSSQL']
        db=SqlServer(dsn);db.initialize()
        project='serve-'+uuid.uuid4().hex;token='member-'+uuid.uuid4().hex
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/'repo';root.mkdir();fixture(root)
            (root/'Core/ExternalManagement.cs').write_text('namespace Demo; public class Service { public int Run()=>1; }\n',encoding='utf-8')
            (root/'Pilot.slnx').write_text('<Solution><Project Path="Core/Core.csproj" /></Solution>',encoding='utf-8')
            git(root,'add','.');git(root,'commit','-m','semantic')
            ref='refs/remotes/origin/main';git(root,'update-ref',ref,'HEAD')
            config={project:{'root':str(root),'ref':ref,'semantic':{'solution':'Pilot.slnx','analyzer':os.environ['KNOWLEDGE_ROSLYN_ANALYZER']},
                             'bootstrap':{'organization':'serve-org','principal':project}}}
            file=Path(tmp)/'sources.json';file.write_text(json.dumps(config),encoding='utf-8')
            with socket.socket() as sock:
                sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
            env={**os.environ,'KNOWLEDGE_MSSQL':dsn,'KNOWLEDGE_INIT_TOKEN':INIT_TOKEN}
            process=subprocess.Popen([sys.executable,'-m','knowledge.server.cli','serve','--sources',str(file),'--port',str(port)],
                                     env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            try:
                url=f'http://127.0.0.1:{port}/v1/rpc'
                def call(action,request,bearer):
                    r=urllib.request.Request(url,data=body(action,project,request),headers={'Content-Type':'application/json','Authorization':'Bearer '+bearer})
                    with urllib.request.urlopen(r,timeout=10) as response:return json.load(response)
                deadline=time.monotonic()+80
                while True:
                    try:
                        value=call('initialize',{'member_token':token},INIT_TOKEN);break
                    except urllib.error.URLError:
                        if process.poll() is not None or time.monotonic()>deadline:raise
                        time.sleep(.2)
                while value['state'] in ('pending','running') and time.monotonic()<deadline:
                    time.sleep(.2)
                    value=call('initialize_status',{'stage':value['stage'],'job':value['job']},token)
                self.assertEqual(value['state'],'ready',value)
                self.assertGreater(value['files'],0);self.assertGreater(value['semantic']['symbols'],0)
                self.assertEqual(call('initialize',{},token),value)
            finally:
                process.terminate()
                try:process.wait(timeout=5)
                except subprocess.TimeoutExpired:process.kill();process.wait()
