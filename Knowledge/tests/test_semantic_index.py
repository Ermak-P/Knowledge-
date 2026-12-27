"""K12 contracts; real Roslyn qualification is separate and requires the SDK."""
import os
from contextlib import closing
from pathlib import Path
import shutil
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from fixtures import git, initialized
from knowledge.core import manual_knowledge, semantic_index as sem, semantic_inputs, status_summary
from knowledge.core.access import consumer_scope
from knowledge.core.util import KnowledgeError


class SemanticFixture(unittest.TestCase):
    def setUp(self):
        self.folder=tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root=Path(self.folder.name)/'project';self.root.mkdir()
        self.analyzer=str(Path(self.folder.name)/'trusted.dll')
        for p in ('Core','Api','Unsupported'):(self.root/p).mkdir()
        (self.root/'Core/Core.csproj').write_text('''<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup>
  <PropertyGroup Condition="'$(Configuration)' == 'Release'"><DefineConstants>$(DefineConstants);RELEASE_ONLY</DefineConstants></PropertyGroup>
</Project>''',encoding='utf8')
        (self.root/'Api/Api.csproj').write_text('''<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup>
  <ItemGroup><ProjectReference Include="../Core/Core.csproj"/><FrameworkReference Include="Microsoft.AspNetCore.App"/></ItemGroup>
</Project>''',encoding='utf8')
        (self.root/'Unsupported/Unsupported.csproj').write_text('''<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>
  <ItemGroup><PackageReference Include="Example.Custom" Version="1.0.0"/></ItemGroup>
</Project>''',encoding='utf8')
        (self.root/'Unsupported/Unverified.cs').write_text('public class Unverified {}\n',encoding='utf8')
        (self.root/'Core/Types.cs').write_text('''namespace Domain;
public interface IService { int Run(int value); }
public partial class Service : IService {
    public int Run(int value) => value;
    public string Run(string value) => value;
}
public partial class Service {}
public enum Choice { One, Two }
public struct Small { }
public record Box<T>(T Value);
#if false
public class Inactive { }
#endif
#if RELEASE_ONLY
public class ReleaseOnly { }
#else
public class DebugOnly { }
#endif
''',encoding='utf8')
        (self.root/'Core/Other.cs').write_text('namespace Other; public class Service {}\n',encoding='utf8')
        (self.root/'Api/Consumer.cs').write_text('''using Domain;
using Microsoft.Extensions.DependencyInjection;
namespace Api;
public class Consumer {
    public int Call(IService service) => service.Run(2);
    public void Wire(IServiceCollection services) { services.AddScoped<IService, Service>(); }
    public void Fake(FakeBuilder f) { f.AddScoped<IService, Service>(); }
}
public class FakeBuilder { public void AddScoped<T, U>() {} }
''',encoding='utf8')
        (self.root/'Pilot.slnx').write_text('''<Solution>
<Project Path="Core/Core.csproj" /><Project Path="Api/Api.csproj" />
<Project Path="Unsupported/Unsupported.csproj" />
</Solution>''',encoding='utf8')
        git(self.root,'init','-b','main');git(self.root,'config','user.name','Synthetic')
        git(self.root,'config','user.email','fixture@example.invalid')
        (self.root/'.gitignore').write_text('.knowledge/\n',encoding='utf8')
        self.commit()
        self.store=initialized(self.root)
        result=manual_knowledge.run(self.store,initialize=True)
        self.assertTrue(result['ok'],result)
        self.settings={'analyzer':self.analyzer,'solution':'Pilot.slnx','configuration':'Debug','target':'net10.0'}

    def commit(self):
        git(self.root,'add','--all');git(self.root,'commit','-m','synthetic')
        git(self.root,'update-ref','refs/remotes/origin/main','HEAD')
        git(self.root,'symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main')

    def prepared(self,config='Debug'):
        with self.store.canonical_connection() as db:snapshot=sem.scope(self.store,db)
        return semantic_inputs.prepare(self.root,snapshot,'Pilot.slnx',config,'net10.0')

    @staticmethod
    def synthetic_result(root,analyzer,request,timeout):
        # A protocol double, NOT Roslyn evidence. Real compiler is tested below.
        ids={}
        nodes=[]
        def node(project,doc,name,kind,path,line=1):
            ident=sem.identifier(project,'net10.0','Debug',doc)
            row={'id':ident,'project':project,'target':'net10.0','configuration':'Debug','documentation_id':doc,
                 'name':name,'signature':doc,'kind':kind,'evidence':[{'path':path,'line':line,'column':1}]}
            nodes.append(row);ids[doc]=ident;return ident
        for p in request['projects']:node(p['path'],'P:'+p['path'],p['assembly'],'project',p['path'])
        a=node('Core/Core.csproj','M:Domain.IService.Run(System.Int32)','Run','method','Core/Types.cs',2)
        b=node('Api/Api.csproj','M:Api.Consumer.Call(Domain.IService)','Call','method','Api/Consumer.cs',5)
        return {'version':1,'input_id':request['input_id'],'compiler':'synthetic-protocol-double',
                'projects':[{'project':p['path'],'reference_packs':['synthetic']} for p in request['projects']],
                'gaps':[],'symbols':nodes,'edges':[{'from':b,'to':a,'kind':'calls','evidence':{'path':'Api/Consumer.cs','line':5,'column':1}}],
                'di':[],'unindexed_calls':0},None

    def test_primary_source_only_and_configuration(self):
        # A dirty feature checkout cannot be the authority for the index.
        git(self.root,'checkout','-b','feature')
        (self.root/'Core/Types.cs').write_text('public class DirtyFeature {}',encoding='utf8')
        debug=self.prepared();release=self.prepared('Release')
        self.assertEqual({p['path'] for p in debug['projects']},{'Core/Core.csproj','Api/Api.csproj'})
        self.assertIn({'project':'Unsupported/Unsupported.csproj','reason':'unsupported-msbuild-item'},debug['gaps'])
        core=next(p for p in debug['projects'] if p['assembly']=='Core')
        api=next(p for p in debug['projects'] if p['assembly']=='Api')
        self.assertEqual(api['reference_locations']['Core/Core.csproj']['line'],3)
        self.assertIn('DEBUG',core['constants']);self.assertNotIn('RELEASE_ONLY',core['constants'])
        self.assertIn('RELEASE_ONLY',next(p for p in release['projects'] if p['assembly']=='Core')['constants'])
        self.assertNotIn('DirtyFeature',str(debug['projects']))
        self.assertIn('Inactive',str(debug['projects']))  # raw input, not a bound symbol
        self.assertEqual(git(self.root,'branch','--show-current'),'feature')

    def test_index_graph_read_is_derived_bounded_and_revision_bound(self):
        before=self.store.path.read_bytes()
        with consumer_scope():
            with self.assertRaisesRegex(KnowledgeError,'knowledge-readonly'):sem.build(self.store,self.settings)
        with patch.object(sem,'run_analyzer',side_effect=self.synthetic_result):
            result=sem.build(self.store,self.settings)
        self.assertEqual(result['state'],'PARTIAL',result)
        self.assertEqual(before,self.store.path.read_bytes())
        with consumer_scope():
            found=sem.query(self.store,'Run',direction='incoming')
            self.assertEqual(found['result'],'matches',found)
            self.assertEqual({s['name'] for s in found['symbols']},{'Run','Call'})
            self.assertEqual(found['relationships'][0]['kind'],'calls')
            self.assertEqual(found['relationships'][0]['evidence']['revision'],result['revision'])
            self.assertTrue(found['coverage']['absence_not_proven'])
            self.assertEqual(sem.query(self.store,'Run',depth=0)['relationships'],[])
            self.assertEqual(sem.query(self.store,'Run',configuration='Release')['symbols'],[])
            self.assertEqual(sem.query(self.store,'Run',max_bytes=256)['symbols'],[])
            self.assertEqual(sem.query(self.store,'NoSuchSymbol')['result'],'semantic-no-match')
        self.assertEqual(status_summary.inspect(self.root)['semantic_index']['state'],'PARTIAL')
        self.assertEqual(before,self.store.path.read_bytes())
        (self.root/'Api/Consumer.cs').write_text('namespace Api; public class Changed {}',encoding='utf8');self.commit()
        with consumer_scope():
            stale=sem.query(self.store,'Run')
            self.assertEqual(stale['symbols'],[]);self.assertEqual(stale['result'],'semantic-primary-refresh-required')
        self.assertTrue(sem.index_path(self.store).is_file())

    def test_analyzer_failure_corrupt_proof_and_tampered_cache(self):
        with patch.object(sem,'run_analyzer',return_value=(None,'dotnet-sdk-unavailable')):
            self.assertEqual(sem.build(self.store,self.settings)['reason'],'dotnet-sdk-unavailable')
        self.assertFalse(sem.index_path(self.store).exists())
        def invalid(*args):
            result,reason=self.synthetic_result(*args);result['symbols'][0]['evidence'][0]['path']='unrelated.cs'
            return result,reason
        with patch.object(sem,'run_analyzer',side_effect=invalid):
            with self.assertRaisesRegex(KnowledgeError,'invalid-semantic-evidence'):sem.build(self.store,self.settings)
        self.assertFalse(sem.index_path(self.store).exists())
        with patch.object(sem,'run_analyzer',side_effect=self.synthetic_result):sem.build(self.store,self.settings)
        with closing(sqlite3.connect(sem.index_path(self.store))) as db, db:
            db.execute("UPDATE semantic_symbols SET payload='{}'")
        with consumer_scope():self.assertEqual(sem.query(self.store,'Run')['result'],'semantic-index-invalid')

    def test_no_unverified_graph_after_primary_moves_mid_analysis(self):
        def move(*args):
            result=self.synthetic_result(*args)
            (self.root/'Core/New.cs').write_text('public class New {}',encoding='utf8');self.commit()
            return result
        with patch.object(sem,'run_analyzer',side_effect=move):
            with self.assertRaisesRegex(KnowledgeError,'semantic-primary-changed-during-analysis'):
                sem.build(self.store,self.settings)
        self.assertFalse(sem.index_path(self.store).exists())

    @unittest.skipUnless(os.getenv('KNOWLEDGE_ROSLYN_ANALYZER') and shutil.which('dotnet'),
                         'requires separately built .NET Roslyn analyzer')
    def test_real_roslyn_symbols_overloads_interfaces_preprocessor_di_and_project_edges(self):
        self.settings['analyzer']=os.environ['KNOWLEDGE_ROSLYN_ANALYZER']
        result=sem.build(self.store,self.settings)
        self.assertEqual(result['projects'],2,result)
        self.assertEqual(result['state'],'PARTIAL',result) # intentionally unsupported package project
        with consumer_scope():
            run=sem.query(self.store,'Run',depth=2,max_items=50,max_bytes=100000)
            overloads=[n for n in run['symbols'] if n['name']=='Run']
            self.assertEqual(len(overloads),3,run)
            self.assertTrue(any('System.Int32' in n['documentation_id'] for n in overloads))
            self.assertTrue(any('System.String' in n['documentation_id'] for n in overloads))
            self.assertTrue(any(e['kind']=='implements_member' for e in run['relationships']),run)
            self.assertTrue(any(e['kind']=='calls' for e in run['relationships']),run)
            service=sem.query(self.store,'Service',depth=2,max_items=50,max_bytes=100000)
            self.assertEqual(service['matched_count'],2,service)
            domain=next(n for n in service['symbols'] if n['documentation_id']=='T:Domain.Service')
            self.assertEqual(len(domain['evidence']),2,domain)
            self.assertTrue(any(e['kind']=='di_registration' for e in service['relationships']),service)
            # A fake method with the same generic spelling is not DI.
            fake=sem.query(self.store,'Fake',depth=1,max_bytes=100000)
            self.assertTrue(any(d['name']=='AddScoped' and not d['resolved'] for d in fake['di']),fake)
            for n,kind in [('Choice','enum'),('Small','struct'),('Box','record')]:
                self.assertTrue(any(s['kind']==kind for s in sem.query(self.store,n)['symbols']))
            self.assertFalse(sem.query(self.store,'Inactive')['symbols'])
            self.assertFalse(sem.query(self.store,'ReleaseOnly')['symbols'])
            self.assertTrue(sem.query(self.store,'DebugOnly')['symbols'])
            self.assertTrue(any(e['kind']=='project_reference' and e['evidence']['line']==3
                                for e in sem.query(self.store,'Api',depth=1,max_bytes=100000)['relationships']))
        release=sem.build(self.store,{**self.settings,'configuration':'Release'})
        self.assertEqual(release['projects'],2,release)
        with consumer_scope():
            self.assertTrue(sem.query(self.store,'ReleaseOnly',configuration='Release')['symbols'])
            self.assertFalse(sem.query(self.store,'DebugOnly',configuration='Release')['symbols'])


@unittest.skipUnless(os.getenv('KNOWLEDGE_ROSLYN_ANALYZER') and shutil.which('dotnet'),
                     'requires separately built .NET Roslyn analyzer')
class EvaluatedRoslynFixture(unittest.TestCase):
    def test_real_outer_tfm_import_and_conditional_project_reference(self):
        from knowledge.core import semantic_evaluated as ev
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder).resolve()
            (root/'Directory.Build.props').write_text(
                '<Project><PropertyGroup><TargetFrameworks>net9.0;net10.0</TargetFrameworks></PropertyGroup></Project>',encoding='utf8')
            for name in ('Core','Dependency'):
                (root/name).mkdir()
                (root/name/'Code.cs').write_text('public class '+name+' {}',encoding='utf8')
            (root/'Dependency/Dependency.csproj').write_text('<Project Sdk="Microsoft.NET.Sdk"/>',encoding='utf8')
            (root/'Core/Core.csproj').write_text(
                '''<Project Sdk="Microsoft.NET.Sdk"><ItemGroup Condition="'$(TargetFramework)' == 'net10.0'">'''
                '<ProjectReference Include="../Dependency/Dependency.csproj"/></ItemGroup></Project>',encoding='utf8')
            paths={p.relative_to(root).as_posix() for p in root.rglob('*') if p.is_file()}
            def read_many(items):
                return {p:{'path':p,'text':(root/p).read_text(encoding='utf8')} for p in items}
            outer=ev.eval_project(root,'Core/Core.csproj','Debug',None,60)['Properties']
            self.assertEqual(set(outer['TargetFrameworks'].split(';')),{'net9.0','net10.0'})
            with self.assertRaisesRegex(KnowledgeError,'semantic-target-not-declared'):
                ev.model(root,'Core/Core.csproj','Debug','net8.0',60,paths,read_many)
            good,_=ev.model(root,'Core/Core.csproj','Debug','net10.0',60,paths,read_many)
            other,_=ev.model(root,'Core/Core.csproj','Debug','net9.0',60,paths,read_many)
            self.assertEqual(good['references'],['Dependency/Dependency.csproj'])
            self.assertEqual(other['references'],[])

    def test_evaluated_msbuild_central_package_references_and_nunit_attributes(self):
        """Use actual MSBuild/restore/compiler with a local synthetic package.

        The package is a tiny test-attribute metadata fixture, not NUnit itself;
        no test execution or external feed is needed for this compiler test.
        """
        import subprocess
        from knowledge.core.engineering_analysis import impact,test_knowledge
        with tempfile.TemporaryDirectory() as folder:
            base=Path(folder).resolve();root=base/'repo';root.mkdir();pkg=base/'fixture-package';pkg.mkdir();feed=base/'feed';feed.mkdir()
            (pkg/'Fixture.csproj').write_text('''<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>
<TargetFramework>net10.0</TargetFramework><AssemblyName>nunit.framework</AssemblyName><PackageId>Knowledge.Fixture.NUnit</PackageId><Version>1.0.0</Version><NuGetAudit>false</NuGetAudit>
</PropertyGroup></Project>''',encoding='utf8')
            (pkg/'Attributes.cs').write_text('''namespace NUnit.Framework;
public sealed class TestAttribute : System.Attribute { }
public sealed class SetUpAttribute : System.Attribute { }
''',encoding='utf8')
            def dotnet(*args,cwd):
                result=subprocess.run(['dotnet',*args],cwd=cwd,capture_output=True,timeout=180)
                self.assertEqual(result.returncode,0,result.stdout.decode('utf-8','replace')[-4000:]+result.stderr.decode('utf-8','replace')[-1000:])
            dotnet('pack',str(pkg/'Fixture.csproj'),'-o',str(feed),'-p:RestoreSources='+str(feed),'-p:NuGetAudit=false',cwd=pkg)
            (root/'.gitignore').write_text('.knowledge/\n.knowledge-control.lock\nobj/\nbin/\n',encoding='utf8')
            (root/'Directory.Build.props').write_text('''<Project><PropertyGroup><TargetFramework>net10.0</TargetFramework><DefineConstants>$(DefineConstants);EVALUATED</DefineConstants><NuGetAudit>false</NuGetAudit></PropertyGroup></Project>''',encoding='utf8')
            (root/'Directory.Packages.props').write_text('''<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup><PackageVersion Include="Knowledge.Fixture.NUnit" Version="1.0.0"/></ItemGroup></Project>''',encoding='utf8')
            for name in ('Core','Tests'):(root/name).mkdir()
            (root/'Core/Core.csproj').write_text('<Project Sdk="Microsoft.NET.Sdk"/>',encoding='utf8')
            (root/'Core/Logic.cs').write_text('''namespace Demo;
#if EVALUATED
public class Logic { public int Calculate() => 5; }
#endif
''',encoding='utf8')
            (root/'Tests/Tests.csproj').write_text('''<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../Core/Core.csproj"/><PackageReference Include="Knowledge.Fixture.NUnit"/></ItemGroup></Project>''',encoding='utf8')
            (root/'Tests/Check.cs').write_text('''using NUnit.Framework;
namespace Demo;
public class CheckBase { [SetUp] public void Setup() { _ = new Logic().Calculate(); } }
public class Check : CheckBase { [Test] public void Verifies() {} }
public class Ambiguous { [Test] public void Checks(int x) {} [Test] public void Checks(string x) {} }
''',encoding='utf8')
            (root/'Demo.slnx').write_text('<Solution><Project Path="Core/Core.csproj"/><Project Path="Tests/Tests.csproj"/></Solution>',encoding='utf8')
            git(root,'init','-b','main');git(root,'config','user.name','Synthetic');git(root,'config','user.email','fixture@example.invalid');git(root,'add','--all');git(root,'commit','-m','synthetic');git(root,'update-ref','refs/remotes/origin/main','HEAD');git(root,'symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main')
            dotnet('restore',str(root/'Tests/Tests.csproj'),'--source',str(feed),'--packages',str(base/'packages'),'-p:NuGetAudit=false',cwd=root)
            store=initialized(root);manual_knowledge.run(store,initialize=True)
            report=sem.build(store,{'analyzer':os.environ['KNOWLEDGE_ROSLYN_ANALYZER'],'solution':'Demo.slnx','evaluated':True})
            self.assertEqual(report.get('projects'),2,report)
            self.assertEqual(report['authority'],'offline-roslyn-evaluated')
            with consumer_scope():
                result=sem.query(store,'Calculate',max_bytes=100000);self.assertTrue(result['symbols'],result)
                test_result=test_knowledge(store,'Calculate',max_bytes=100000)
                self.assertEqual(len(test_result['tests']),1,test_result)
                self.assertEqual(test_result['tests'][0]['test']['test']['framework'],'NUnit')
                self.assertTrue(test_result['tests'][0]['fixture_lifecycle'])
                self.assertEqual(test_result['tests'][0]['test']['name'],'Verifies')
                self.assertFalse(test_result['tests'][0]['execution_coverage_verified'])
                self.assertTrue(impact(store,query='Calculate',max_bytes=100000)['required_test_candidates'])
            # Real compiler symbols, synthetic NUnit3 XML (offline fixture).
            # The XML supplies a parameterized name but no exact overload ID.
            from knowledge.core import engineering_analysis as ea, engineering_records as er
            revision=report['revision'];xml=base/'nunit.xml'
            xml.write_text('<test-run><test-suite type="Assembly" name="Tests.dll"><test-case fullname="Demo.Ambiguous.Checks(1)" classname="Demo.Ambiguous" methodname="Checks" result="Failed"/></test-suite></test-run>',encoding='utf8')
            run=ea.import_results(store,xml,revision,'Demo.slnx','Debug','net10.0')['run']
            mapped=ea.test_knowledge(store,'Ambiguous',max_bytes=100000)
            self.assertEqual(mapped['unmapped_or_ambiguous_test_results'],1)
            self.assertEqual(len(mapped['tests']),2)
            with store.connection() as db:case=er.latest(db,'run')[run]['data']['cases'][0]['id']
            selected={'kind':'test','id':mapped['tests'][0]['test']['id'],'revision':revision,'solution':'Demo.slnx','configuration':'Debug','target':'net10.0'}
            request={'action':'trace','id':'overload','expected_revision':0,'data':{'from':selected,'to':{'kind':'test_result','run':run,'case':case},'relation':'verified_by','reason':'Reviewed test link','status':'active'}}
            with self.assertRaisesRegex(KnowledgeError,'ambiguous-review-required'):er.manage(store,request)
            request['data']['test_mapping']={'author':'Fixture operator','reason':'Explicit selected overload'};er.manage(store,request)
            row=er.trace(store,max_bytes=100000)['links'][0]
            self.assertEqual(row['test_mapping']['kind'],'operator-reviewed');self.assertFalse(row['test_mapping']['unique'])

