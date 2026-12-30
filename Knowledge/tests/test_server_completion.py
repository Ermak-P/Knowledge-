"""Server-native workflows and SQL Server qualification, no SQLite runtime fallback."""
import hashlib
import os
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch
from fixtures import fixture,git,initialized,addition,legacy_addition
from confluence_fixtures import document
from knowledge.core import lifecycle as life, confluence as cf
from knowledge.core.util import KnowledgeError,digest
from knowledge.server import documents,review_batches,background
from knowledge.server.discovery import scan
from knowledge.server.domain import context
from knowledge.server.mssql import SqlServer
from knowledge.server.migrate import migrate,snapshot


class ContractTests(unittest.TestCase):
    def test_delta_requires_verified_exact_evidence(self):
        records=legacy_addition()['records'];claim=records['claims'][0];source={'identity':'source','state':'captured'}
        full=context(records,{'task':'synthetic basket','known':{}},1,source,{claim['id']})
        known=full['context_delivery']['fingerprints']
        next_=context(records,{'task':'synthetic basket','known':known},1,source,{claim['id']})
        self.assertEqual(next_['claims'],[]);self.assertEqual(next_['evidence'],[])
        self.assertEqual(next_['context_delivery']['unchanged'][0]['id'],claim['id'])
        records['evidence'][0]['description']='Changed proof'
        self.assertTrue(context(records,{'task':'synthetic basket','known':known},1,source,{claim['id']})['claims'])
        self.assertTrue(context(records,{'task':'synthetic basket','known':known},1,source)['claims'])
    def test_scope_and_exact_document_versions(self):
        scope=documents.scope_request({'roots':['https://docs.example.invalid/wiki'],'spaces':['IPM']})
        meta,_=documents.prepare(document(space_key='IPM'))
        self.assertTrue(documents.scope_allows(scope,meta))
        self.assertFalse(documents.scope_allows(scope,{**meta,'url':'https://docs.example.invalid/wiki-other/page'}))
        self.assertFalse(documents.scope_allows(scope,{**meta,'space_key':'Other'}))
    def test_source_checkpoint_reuses_completed_extraction(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);ref='refs/remotes/origin/main';git(root,'update-ref',ref,'HEAD')
            config={'root':str(root),'ref':ref}
            class Cache:
                rows={}
                def read(self,identity,needed):return self.rows.copy()
                def write(self,identity,rows):self.rows.update(rows)
            cache=Cache();first,rows=scan(config,None,{},cache)
            self.assertTrue(cache.rows)
            with patch('knowledge.server.discovery.extract',side_effect=AssertionError('re-extracted completed file')):
                second,again=scan(config,None,{},cache)
            self.assertEqual(first,second);self.assertEqual(rows,again)


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'),'requires disposable SQL Server')
class NativeSqlTests(unittest.TestCase):
    def setUp(self):
        self.db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);self.db.install();suffix=uuid.uuid4().hex;self.org='org-'+suffix;self.project='native-'+suffix
        self.author=self.db.provision(self.org,self.project,'writer-'+suffix,'contributor');self.reviewer=self.db.provision(self.org,self.project,'reviewer-'+suffix,'reviewer');self.admin=self.db.provision(self.org,self.project,'admin-'+suffix,'admin')
    def call(self,action,request=None,token=None):return self.db.execute(token or self.author,self.project,action,request or {})
    def submit(self,batch,generation):return self.call('batch_submit',{'batch':batch,'expected_generation':generation})['id']
    def approve(self,i,**kw):return self.call('batch_review',{'id':i,'decision':'approved',**kw},self.reviewer)
    def test_revision_lifecycle_and_global_graph(self):
        first=addition('old','Old synthetic rule','INFERRED');i=self.submit(first,0)
        with self.assertRaisesRegex(KnowledgeError,'forbidden'):self.call('batch_review',{'id':i,'decision':'approved'},self.author)
        own=self.call('batch_submit',{'batch':first,'expected_generation':0},self.reviewer)['id']
        with self.assertRaisesRegex(KnowledgeError,'self-review-forbidden'):self.approve(own)
        self.assertEqual(self.approve(i)['generation'],1)
        new=addition('new','New synthetic rule','INFERRED')
        new['operations'].append(life.op('supersede','claims','old',1,successor='new'))
        i=self.submit(new,1);self.approve(i)
        previous=self.call('lookup',{'id':'old','kind':'claims'});self.assertEqual(previous['lifecycle'],'superseded')
        self.assertEqual(self.call('history',{'id':'old'})['items'][0]['legacy']['successor'],'new')
        self.assertEqual([r['id'] for r in self.call('context',{'task':'synthetic rule'})['claims']],['new'])
        with self.assertRaisesRegex(KnowledgeError,'stale-expected-revision'):self.submit(life.batch([life.op('retire','claims','new',0)],'Stale revision'),2)
        # A successor chain must terminate at an active record; reject retirement.
        with self.assertRaises(KnowledgeError):self.submit(life.batch([life.op('retire','claims','new',1)],'Retirement would break successor chain'),2)
    def test_documents_and_reviewed_exact_quotes(self):
        page=document(space_key='IPM')
        with self.assertRaisesRegex(KnowledgeError,'forbidden'):self.call('document_register',{'page':page})
        self.call('document_scope',{'roots':['https://docs.example.invalid/wiki'],'spaces':['IPM']},self.admin)
        with self.assertRaisesRegex(KnowledgeError,'confluence-page-outside-approved-scope'):self.call('document_register',{'page':{**page,'space_key':'other'}},self.reviewer)
        receipt=self.call('document_register',{'page':page},self.reviewer);source=receipt['source']
        self.assertEqual(self.call('document_get',{'id':source['identity']})['content'],page['content'])
        self.assertEqual(len(self.call('document_search',{'task':'shipping'})['items']),1)
        value=addition('document.rule','Synthetic checkout requires a shipping address.','INFERRED');value['source']=source
        e=next(op['payload'] for op in value['operations'] if op['kind']=='evidence')
        e.update(source={**source,'reference':page['url']},description='invented quote',content_hash=receipt['content_hash'],location='normalized-text#L1')
        with self.assertRaisesRegex(KnowledgeError,'confluence-evidence-unverified'):self.submit(value,0)
        e['description']=page['content'].strip();i=self.submit(value,0);self.approve(i)
        self.assertEqual(self.call('context',{'task':'shipping'})['claims'][0]['status'],'NEEDS_HUMAN_CONFIRMATION')
        self.call('document_register',{'page':{**page,'version':2,'content':'New shipping document.'}},self.reviewer)
        self.assertEqual(self.call('document_get',{'id':source['identity']})['content'],'New shipping document.')
    def test_resumable_document_review_and_disjoint_approvals(self):
        self.call('document_scope',{'roots':['https://docs.example.invalid/wiki']},self.admin)
        page=document(content='Synthetic requirement is reviewed.\n'+'X'*3000)
        self.call('document_register',{'page':page},self.reviewer)
        first=self.call('document_review_next',token=self.reviewer)['work'];self.assertEqual(first['start'],0)
        request={k:v for k,v in first.items() if k not in ('title','text')};request['findings']=[{'statement':'Synthetic reviewed requirement','role':'requirement','quote':'Synthetic requirement is reviewed.'}]
        result=self.call('document_review_submit',request,self.reviewer);self.assertFalse(result['client_reported_complete'])
        self.assertEqual(self.call('document_review_submit',request,self.reviewer),result)
        second=self.call('document_review_next',token=self.reviewer)['work'];self.assertEqual(second['start'],2000)
        request={k:v for k,v in second.items() if k not in ('title','text')};request['findings']=[]
        self.assertTrue(self.call('document_review_submit',request,self.reviewer)['client_reported_complete'])
        self.assertIsNone(self.call('document_review_next',token=self.reviewer)['work'])
        other=self.submit(addition('disjoint','Unrelated reviewed rule','INFERRED'),0);self.approve(other)
        self.call('batch_review',{'id':result['proposal'],'decision':'approved'},self.admin)
        self.assertEqual(self.call('status')['generation'],2)
    def test_migration_activates_pending_candidates_and_documents(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);store=initialized(root);store.submit(addition('pending','Pending synthetic candidate','INFERRED'));cf.register(store,document())
            path=root/'.knowledge/store.sqlite3'
            with snapshot(path) as source:identity=source.execute("SELECT value FROM metadata WHERE key='project'").fetchone()[0]
            preview=migrate(None,path,identity,self.project,'',False);self.db.bind_migration(self.project,identity,self.admin)
            migrate(self.db,path,identity,self.project,self.admin,True,preview['digest'])
            self.assertEqual(self.call('status')['records'],0)
            self.assertEqual(self.call('document_list')['items'][0]['state'],'unverified')
            pending=self.call('legacy_candidates',token=self.reviewer)['items'];self.assertEqual(len(pending),1)
            result=self.call('legacy_decide',{'id':pending[0]['id'],'decision':'submit','expected_generation':0},self.reviewer)
            self.call('batch_review',{'id':result['proposal'],'decision':'approved'},self.admin)
            self.assertEqual(self.call('status')['records'],2)
            self.assertTrue(migrate(self.db,path,identity,self.project,self.admin,True,preview['digest'])['duplicate'])
            self.assertFalse(self.call('legacy_candidates',token=self.reviewer)['items'])
    def test_native_decision_dictionary_and_legacy_registry(self):
        from knowledge.core import engineering_records as er
        decision={'decision':'Use synthetic architecture','reason':'Reviewed test decision','scope':['project-wide'],'constraints':[],'alternatives':[],'source':{'kind':'user','reference':'explicit test approval'},'status':'active','review_when':'Architecture changes','review_due':None,'superseded_by':None}
        term={'canonical':'Shipping','aliases':['Shipment'],'definition':'Synthetic vocabulary','source':{'kind':'user','reference':'explicit test approval'},'targets':[],'status':'active'}
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);store=initialized(root)
            with store.connection(True) as db:er.save(db,'decision','legacy',0,decision)
            path=root/'.knowledge/store.sqlite3'
            with snapshot(path) as source:identity=source.execute("SELECT value FROM metadata WHERE key='project'").fetchone()[0]
            preview=migrate(None,path,identity,self.project,'',False);self.db.bind_migration(self.project,identity,self.admin)
            migrate(self.db,path,identity,self.project,self.admin,True,preview['digest'])
            migrated=self.call('decisions',{'query':'synthetic'})['decisions'][0];self.assertEqual(migrated['origin'],'legacy');self.assertFalse(migrated['current'])
            self.call('engineering_save',{'kind':'decision','id':'legacy','expected_revision':1,'data':decision},self.admin)
            self.assertTrue(self.call('decisions',{'query':'synthetic'})['decisions'][0]['current'])
            self.call('engineering_save',{'kind':'term','id':'shipping','expected_revision':0,'data':term},self.admin)
            self.assertTrue(self.call('dictionary',{'query':'Shipment'})['terms'][0]['current'])
            self.approve(self.submit(addition('shipping','Shipping rules','INFERRED'),0))
            result=self.call('context',{'task':'Shipment','use_dictionary':True});self.assertTrue(result['claims']);self.assertEqual(result['dictionary_aliases'][0]['canonical'],'Shipping')
            self.assertEqual(len(self.call('decisions',{'history':True})['decisions'][0]['history']),2)
    def test_background_lesson_reverified_on_source_revision(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);ref='refs/remotes/origin/main';git(root,'update-ref',ref,'HEAD');configs={self.project:{'root':str(root),'ref':ref}}
            self.call('enqueue',{'kind':'refresh-source','key':'refresh'});self.assertTrue(self.db.source_work_once(configs))
            path='Core/ExternalManagement.cs';raw=(root/path).read_bytes();value={'path':path,'line':1,'anchor':raw.decode().splitlines()[0],'statement':'Synthetic management interface','hashes':['sha256:'+hashlib.sha256(raw).hexdigest()]}
            self.call('enqueue',{'kind':'source-lesson','key':'lesson','observation':value});self.assertTrue(background.run_once(self.db,configs))
            batches=self.call('batches',token=self.reviewer)['items'];self.assertEqual(len(batches),1)
            status=self.call('source_status');self.approve(batches[0]['id'],confirm_source=True,source_identity=status['identity'],source_revision=status['revision'])
            first=self.call('context',{'task':'management interface','include_unconfirmed':False,'known':{}});self.assertTrue(first['claims']);known=first['context_delivery']['fingerprints']
            self.assertTrue(self.call('context',{'task':'management interface','known':known})['context_delivery']['unchanged'])
            self.assertTrue(self.call('context',{'task':'unrelated','source_paths':[path]})['claims'])
            # Current confirmed facts can be updated via independent native
            # review and receive a new attestation without replacing history.
            claim=first['claims'][0];claim={**claim,'status':'INFERRED','last_verified':None}
            batch=life.batch([life.op('update','claims',claim['id'],1,claim)],'Repeat source attestation')
            self.approve(self.submit(batch,1),confirm_source=True,source_identity=status['identity'],source_revision=status['revision'])
            self.assertEqual(self.call('lookup',{'id':claim['id'],'kind':'claims'})['revision'],2)
    @unittest.skipUnless(os.environ.get('KNOWLEDGE_ROSLYN_ANALYZER'),'requires compiled real Roslyn analyzer')
    def test_real_roslyn_server_graph(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root)
            (root/'Core/ExternalManagement.cs').write_text('namespace Demo; public interface IService { int Run(); } public class Service : IService { public int Run()=>1; } public class Consumer { public int Call(IService service)=>service.Run(); }\n',encoding='utf8')
            (root/'Pilot.slnx').write_text('<Solution><Project Path="Core/Core.csproj" /></Solution>',encoding='utf8')
            git(root,'add','.');git(root,'commit','-m','semantic');ref='refs/remotes/origin/main';git(root,'update-ref',ref,'HEAD')
            configs={self.project:{'root':str(root),'ref':ref,'semantic':{'analyzer':os.environ['KNOWLEDGE_ROSLYN_ANALYZER'],'solution':'Pilot.slnx'}}}
            self.call('enqueue',{'kind':'refresh-source','key':'refresh'});self.assertTrue(self.db.source_work_once(configs))
            self.call('enqueue',{'kind':'refresh-semantic','key':'semantic'});self.assertTrue(background.run_once(self.db,configs))
            result=self.call('symbols',{'query':'Run'});self.assertEqual(result['result'],'matches',self.call('jobs'))
            self.assertTrue(any(r['name']=='Run' for r in result['symbols']));self.assertTrue(result['relationships'])
            self.assertTrue(self.call('architecture')['components'])
            (root/'Core/ExternalManagement.cs').write_text('public class NewClass {}\n',encoding='utf8');git(root,'add','.');git(root,'commit','-m','new');git(root,'update-ref',ref,'HEAD')
            self.call('enqueue',{'kind':'refresh-source','key':'refresh2'});self.assertTrue(self.db.source_work_once(configs));self.assertEqual(self.call('symbols',{'query':'Run'})['result'],'semantic-index-stale-or-scope-unavailable')
