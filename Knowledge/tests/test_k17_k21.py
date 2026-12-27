"""K17–K21 host, revision, receipt, scope and integration contracts.

Synthetic analyzer output exercises the protocol; it is not Roslyn execution.
The real compiler test in test_semantic_index qualifies the analyzer separately.
"""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from fixtures import initialized,git,approve
from confluence_fixtures import document,proposal
from knowledge.core import (semantic_index as sem, semantic_inputs, semantic_evaluated as ev, semantic_incremental as inc,
                            manual_knowledge, engineering_analysis as ea, engineering_records as er, confluence, confluence_sync,
                            learning,read_projection,status_summary)
from knowledge.core.access import consumer_scope
from knowledge.core.util import KnowledgeError


class EngineeringFixture(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup);self.base=Path(temp.name).resolve();self.root=self.base/'repo';self.root.mkdir()
        host=self.base/'host';host.mkdir();cache=patch.object(read_projection,'cache_root',return_value=host/'cache');cache.start();self.addCleanup(cache.stop)
        self.analyzer=str(self.base/'Analyzer.dll')
        self.projects={'Core':[], 'App':['Core'], 'Tests':['App'], 'Independent':[]}
        for name,refs in self.projects.items():
            directory=self.root/name;directory.mkdir()
            (directory/(name+'.csproj')).write_text('<Project Sdk="Microsoft.NET.Sdk">\n<PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>\n<ItemGroup>\n'+''.join(f'<ProjectReference Include="../{r}/{r}.csproj" />\n' for r in refs)+'</ItemGroup></Project>',encoding='utf8')
            (directory/'Source.cs').write_text(f'namespace Demo;\npublic class {name} {{ public void Work() {{ }} }}\n',encoding='utf8')
        (self.root/'Demo.slnx').write_text('<Solution>'+''.join(f'<Project Path="{p}/{p}.csproj" />' for p in self.projects)+'</Solution>',encoding='utf8')
        (self.root/'schema.sql').write_text('SELECT 1;\n',encoding='utf8')
        (self.root/'.gitignore').write_text('.knowledge/\n.knowledge-control.lock\nobj/\nbin/\n',encoding='utf8')
        git(self.root,'init','-b','main');git(self.root,'config','user.name','Synthetic');git(self.root,'config','user.email','fixture@example.invalid');git(self.root,'config','core.autocrlf','false');self.commit()
        self.store=initialized(self.root);self.assertTrue(manual_knowledge.run(self.store,initialize=True)['ok'])
        self.settings={'analyzer':self.analyzer,'solution':'Demo.slnx','target':'net10.0','configuration':'Debug'}

    def commit(self,primary=True):
        git(self.root,'add','--all');git(self.root,'commit','-m','synthetic')
        if primary:
            git(self.root,'update-ref','refs/remotes/origin/main','HEAD');git(self.root,'symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main')
        return git(self.root,'rev-parse','HEAD').strip()

    @staticmethod
    def symbol_id(project,name):return sem.identifier(f'{project}/{project}.csproj','net10.0','Debug',f'M:Demo.{project}.{name}')

    def analyzer_result(self,root,analyzer,request,timeout):
        nodes=[];edges=[];present={p['path'].split('/')[0] for p in request['projects']}
        def make(p,name,kind,doc,path,line=1,test=None):
            project=f'{p}/{p}.csproj';ident=sem.identifier(project,'net10.0','Debug',doc)
            nodes.append(dict(id=ident,project=project,target='net10.0',configuration='Debug',documentation_id=doc,name=name,
                signature=doc,kind=kind,evidence=[{'path':path,'line':line,'column':1}],accessibility='Public',test=test));return ident
        for p in sorted(present):
            make(p,p,'project','P:'+f'{p}/{p}.csproj',f'{p}/{p}.csproj')
            name='Checks' if p=='Tests' else 'Work';test={'framework':'NUnit','full_name':'Demo.Tests.Checks','attributes':['TestAttribute'],'is_test':True,'is_lifecycle':False} if p=='Tests' else None
            make(p,name,'method',f'M:Demo.{p}.{name}',f'{p}/Source.cs',2,test)
        for p,refs in self.projects.items():
            if p not in present:continue
            for ref in refs:
                if ref not in present:continue
                model=next(m for m in request['projects'] if m['path']==f'{p}/{p}.csproj')
                project=lambda n:sem.identifier(f'{n}/{n}.csproj','net10.0','Debug','P:'+f'{n}/{n}.csproj')
                edges.append({'from':project(p),'to':project(ref),'kind':'project_reference','evidence':{'path':model['path'],**model['reference_locations'][f'{ref}/{ref}.csproj']}})
                edges.append({'from':self.symbol_id(p,'Checks' if p=='Tests' else 'Work'),'to':self.symbol_id(ref,'Work'),'kind':'calls','evidence':{'path':f'{p}/Source.cs','line':2,'column':1}})
        return {'version':1,'input_id':request['input_id'],'compiler':'synthetic','projects':[{'project':m['path'],'reference_packs':['synthetic']} for m in request['projects']],
                'gaps':[],'symbols':nodes,'edges':edges,'di':[],'unindexed_calls':0},None

    def build(self,**kwargs):
        with patch.object(sem,'run_analyzer',side_effect=self.analyzer_result):return sem.build(self.store,{**self.settings,**kwargs})

    def decision(self,**kwargs):
        return dict(decision='Use NUnit',reason='Project standard',scope=['testing','NUnit'],constraints=['Do not use VSTest'],alternatives=['VSTest rejected'],source={'kind':'user','reference':'Explicit operator decision'},status='active',review_when='When operator changes the test framework',review_due=None,superseded_by=None,**kwargs)

    def record_decision(self,identifier='nunit',expected=0,data=None):return er.manage(self.store,{'action':'decision','id':identifier,'expected_revision':expected,'data':data or self.decision()})

    def link(self,identifier,left,right,relation,expected=0,status='active'):
        return er.manage(self.store,{'action':'trace','id':identifier,'expected_revision':expected,'data':{'from':left,'to':right,'relation':relation,'reason':'Reviewed source correspondence','status':status}})

    def endpoint(self,project,name,kind='symbol'):
        return {'kind':kind,'id':self.symbol_id(project,name),'revision':git(self.root,'rev-parse','HEAD').strip(),'solution':'Demo.slnx','configuration':'Debug','target':'net10.0'}

    def test_k17_incremental_component_reuse_and_tamper(self):
        with patch.object(inc,'toolchain',return_value='synthetic-toolchain'), patch.object(sem,'run_analyzer',side_effect=self.analyzer_result) as compile:
            first=sem.build(self.store,self.settings);self.assertEqual(first['incremental']['compiled_projects'],4,first);self.assertEqual(compile.call_count,2)
            second=sem.build(self.store,self.settings);self.assertEqual(second['incremental']['reused_projects'],4,second);self.assertEqual(compile.call_count,2)
            (self.root/'Independent/Source.cs').write_text('namespace Demo;\npublic class Independent { } // changed\n',encoding='utf8');self.commit();manual_knowledge.run(self.store,initialize=False)
            changed=sem.build(self.store,self.settings);self.assertEqual(changed['incremental']['reused_projects'],3,changed);self.assertEqual(changed['incremental']['compiled_projects'],1)
            with closing(sqlite3.connect(sem.index_path(self.store))) as db,db:db.execute("UPDATE semantic_component_cache SET seal='bad'")
            tampered=sem.build(self.store,self.settings);self.assertEqual(tampered['incremental']['compiled_projects'],4,tampered)

    def test_k17_working_commit_is_separate_and_dirty_not_evaluated(self):
        primary=self.build();git(self.root,'checkout','-b','feature');(self.root/'Core/Source.cs').write_text('namespace Demo;\npublic class Feature { }\n');head=self.commit(primary=False)
        working=self.build(scope='working');self.assertEqual(working['revision'],head);self.assertNotEqual(head,primary['revision'])
        self.assertEqual(sem.query(self.store,'Work')['revision'],primary['revision'])
        self.assertEqual(sem.query(self.store,'Work',scope_kind='working')['revision'],head)
        (self.root/'Core/Source.cs').write_text('dirty')
        with self.assertRaisesRegex(KnowledgeError,'evaluated-checkout-must-be-clean'):self.build(scope='working',evaluated=True)
        # Working index continues to describe only the committed HEAD, not the dirty bytes.
        self.assertEqual(sem.query(self.store,'Work',scope_kind='working')['workspace_scope'],'working')

    def test_k17_assets_validation_and_evaluated_membership(self):
        project=self.root/'Core/Core.csproj';obj=self.root/'Core/obj';obj.mkdir();packages=self.base/'packages';pkg=packages/'fixture/1.0.0/lib/net10.0';pkg.mkdir(parents=True)
        dll=pkg/'fixture.dll';dll.write_bytes(b'synthetic metadata fixture')
        assets=obj/'project.assets.json';data={'project':{'restore':{'projectPath':str(project)},'frameworks':{'net10.0':{'dependencies':{'Fixture':{'version':'[1.0.0, )'}}}}},
          'targets':{'net10.0':{'Fixture/1.0.0':{'type':'package','compile':{'lib/net10.0/fixture.dll':{}}}}},'libraries':{'Fixture/1.0.0':{'path':'fixture/1.0.0'}},'packageFolders':{str(packages):{}}};assets.write_text(json.dumps(data))
        props={'TargetFramework':'net10.0','AssemblyName':'Core','MSBuildProjectFullPath':str(project),'ProjectAssetsFile':str(assets),'DefineConstants':'TRACE;EVALUATED','Nullable':'enable','OutputType':'Library'}
        items={'Compile':[{'FullPath':str(project.parent/'Source.cs')}],'PackageReference':[{'Identity':'Fixture'}],'PackageVersion':[{'Identity':'Fixture','Version':'1.0.0'}],'Using':[{'Identity':'System'}]}
        with patch.object(ev,'eval_project',return_value={'Properties':props,'Items':items}):
            model,gaps=ev.model(self.root,'Core/Core.csproj','Debug','net10.0',10,{'Core/Source.cs','Core/Core.csproj'},lambda paths:{p:{'path':p,'text':(self.root/p).read_text()} for p in paths})
        self.assertIn('EVALUATED',model['constants']);self.assertEqual(model['reference_files'][0]['sha256'],hashlib.sha256(dll.read_bytes()).hexdigest());self.assertEqual(model['global_usings'],['global using System;']);self.assertTrue(gaps)
        items['PackageVersion'][0]['Version']='2.0.0'
        with self.assertRaisesRegex(KnowledgeError,'nuget-assets-dependency-version-mismatch'):ev.package_assets(self.root,'Core/Core.csproj',props,items,'net10.0')

    def test_k18_impact_direct_indirect_contract_tests_and_unmapped(self):
        self.build();before=self.store.path.read_bytes()
        with consumer_scope():
            result=ea.impact(self.store,query=self.symbol_id('Core','Work'),source_paths=['Missing.cs'],max_bytes=100000)
        by_id={x['id']:x for x in result['affected']}
        self.assertEqual(by_id[self.symbol_id('Core','Work')]['distance'],0);self.assertEqual(by_id[self.symbol_id('App','Work')]['distance'],1);self.assertEqual(by_id[self.symbol_id('Tests','Checks')]['distance'],2)
        self.assertEqual(result['unmapped_paths'],['Missing.cs']);self.assertTrue(result['partial']);self.assertTrue(result['required_test_candidates']);self.assertIn(self.symbol_id('Core','Work'),result['public_contracts']);self.assertEqual(before,self.store.path.read_bytes())

    def test_k46_impact_bounds_missing_stale_and_available_graphs(self):
        from knowledge.adapters.dsh.native_read import dispatch
        from knowledge.core.util import canonical_json
        paths = ['Core/Source.cs', *[f'Исходники/Модуль{i:03}.cs' for i in range(20)]]
        for budget in (256, 512, 2048):
            with self.subTest(stage='missing', budget=budget):
                result = ea.impact(self.store, source_paths=paths, max_bytes=budget)
                self.assertEqual(result['result'], 'semantic-index-unavailable')
                self.assertEqual(result['requested_path_count'], len(paths))
                self.assertLessEqual(len(canonical_json(result).encode()), budget)
        self.build()
        before = self.store.path.read_bytes()
        for budget in (256, 512, 2048):
            with self.subTest(stage='available', budget=budget):
                result = ea.impact(self.store, source_paths=paths, max_bytes=budget)
                self.assertLessEqual(len(canonical_json(result).encode()), budget)
                self.assertTrue(result['partial'])
            with self.subTest(stage='stale', budget=budget), patch.object(sem, 'snapshot_current', return_value=False):
                result = ea.impact(self.store, source_paths=paths, max_bytes=budget)
                native = dispatch(self.root, {'tool':'knowledge_impact',
                    'arguments':{'source_paths':paths,'max_bytes':budget}})
                self.assertEqual(result, json.loads(native))
                self.assertEqual(result['result'], 'semantic-index-invalid-or-stale')
                self.assertEqual(result['requested_path_count'], len(paths))
                self.assertLessEqual(len(native.encode()), budget)
        self.assertEqual(before, self.store.path.read_bytes())

    def test_k19_nunit_artifact_history_and_potential_flaky(self):
        self.build();head=git(self.root,'rev-parse','HEAD').strip();xml=self.base/'nunit.xml'
        for outcome in ('Passed','Failed'):
            xml.write_text(f'<test-run><test-suite><test-case fullname="Demo.Tests.Checks(1)" classname="Demo.Tests" methodname="Checks" result="{outcome}" duration="0.01"/></test-suite></test-run>')
            saved=ea.import_results(self.store,xml,head,'Demo.slnx','Debug','net10.0');self.assertEqual(saved['state'],'IMPORTED')
            self.assertEqual(ea.import_results(self.store,xml,head,'Demo.slnx','Debug','net10.0')['state'],'EXISTING')
        result=ea.test_knowledge(self.store,self.symbol_id('Core','Work'),max_bytes=100000);row=result['tests'][0]
        self.assertEqual(row['history_count'],2);self.assertTrue(row['potential_flaky']);self.assertFalse(row['execution_coverage_verified']);self.assertTrue(row['impact_path']);self.assertTrue(row['static_dependencies'])
        with self.assertRaisesRegex(KnowledgeError,'invalid-nunit-xml'):ea.parse_nunit(b'<!DOCTYPE test-run [<!ENTITY x SYSTEM "file:///etc/passwd">]><test-run/>')
        with consumer_scope(),self.assertRaisesRegex(KnowledgeError,'knowledge-readonly'):ea.import_results(self.store,xml,head,'Demo.slnx','Debug','net10.0')
        test=self.endpoint('Tests','Checks','test')
        run=er.latest
        with self.store.connection() as db:
            data=run(db,'run')[saved['run']]['data']
        self.link('execution',test,{'kind':'test_result','run':saved['run'],'case':data['cases'][0]['id']},'verified_by')
        status=status_summary.inspect(self.root)['engineering'];self.assertEqual(status['test_runs'],2)

    def test_k20_trace_exact_proofs_coverage_staleness_and_gc(self):
        self.build();source=confluence.register(self.store,document())['source'];quote='Synthetic checkout requires a shipping address.'
        self.store.submit(proposal(self.store,source,quote=quote));approve(self.store)
        doc={**source,'quote':quote};claim={'kind':'claim','id':'cf.claim','revision':1};node=self.endpoint('Core','Work');test=self.endpoint('Tests','Checks','test')
        before=er.trace(self.store,'cf.claim',max_bytes=100000);self.assertTrue(before['requirements_coverage'][0]['review_required'])
        self.link('document',claim,doc,'documented_by');self.link('implementation',node,claim,'implements');self.link('tests',claim,test,'verified_by')
        sql={'kind':'source','path':'schema.sql','revision':node['revision'],'content_hash':'sha256:'+hashlib.sha256(sem.git.git_process(self.root,'show',node['revision']+':schema.sql').stdout).hexdigest(),'line':1,'quote':'SELECT 1;'}
        self.link('sql',sql,claim,'implements')
        with self.assertRaisesRegex(KnowledgeError,'trace-evidence-not-current'):self.link('fake',node,{**doc,'quote':'Fabricated sentence'},'implements')
        good=er.trace(self.store,'cf.claim',max_bytes=100000);self.assertEqual(len(good['links']),4);self.assertTrue(all(x['current'] for x in good['links']));self.assertFalse(good['requirements_coverage'][0]['review_required'])
        self.link('discrepancy',sql,claim,'contradicts')
        conflict=er.trace(self.store,'cf.claim',max_bytes=100000)['requirements_coverage'][0]
        self.assertEqual(conflict['discrepancies'],['discrepancy']);self.assertTrue(conflict['review_required'])
        impact=ea.impact(self.store,query=self.symbol_id('Core','Work'),max_bytes=100000)
        self.assertTrue(any(x['requirement']['endpoint']['kind']=='confluence' for x in impact['business_rules']))
        confluence.register(self.store,document(version=2,content='Changed shipping requirement.'))
        stale=er.trace(self.store,'cf.claim',max_bytes=100000);self.assertFalse(next(x for x in stale['links'] if x['id']=='document')['current']);self.assertTrue(stale['requirements_coverage'][0]['review_required'])
        confluence_sync.collect(self.store,keep=0)
        with self.store.connection() as db:self.assertEqual(confluence.snapshot(db,source['snapshot'])['version'],1)

    def test_k21_version_and_scope_rules_no_implicit_approval(self):
        self.record_decision();self.assertEqual(er.decisions(self.store,'NUnit')['decisions'][0]['revision'],1)
        with self.assertRaisesRegex(KnowledgeError,'engineering-revision-conflict'):self.record_decision()
        with consumer_scope(),self.assertRaisesRegex(KnowledgeError,'knowledge-readonly'):self.record_decision('forbidden')
        rules=learning.project_rules(self.root,'Write NUnit tests',standalone=True)['agent'];self.assertTrue(any(x['id']=='decision:nunit:1' for x in rules))
        self.assertFalse(any(x.get('id','').startswith('decision:') for x in learning.project_rules(self.root,'Sort customer names',standalone=True).get('agent',[])))
        data=self.decision();data['status']='proposed';self.record_decision('future',data=data);self.assertEqual(len(er.decisions(self.store,'NUnit')['decisions']),1)
        revised=self.decision();revised['constraints']=['Use NUnit runner only'];self.record_decision(expected=1,data=revised)
        result=er.decisions(self.store,'NUnit',history=True,max_bytes=100000)['decisions'][0];self.assertEqual(result['revision'],2);self.assertEqual(len(result['history']),2)
        self.assertIn('engineering',self.store.export());self.assertTrue(self.store.validate()['ok'])

    def test_corrupt_engineering_record_fails_closed(self):
        self.record_decision()
        with closing(sqlite3.connect(self.store.path)) as db,db:db.execute("UPDATE metadata SET value='{}' WHERE key LIKE 'engineering-v1:decision:%'")
        with self.assertRaises(KnowledgeError):self.store.validate()
