"""All fixture statements/history are synthetic, never production records."""
import hashlib
import json
import subprocess
from pathlib import Path
from knowledge.core.store import Store, empty
from knowledge.core import lifecycle as life
from knowledge.core.util import digest


def legacy_addition(name='synthetic.rule', statement='Synthetic basket preserves quantities.',status='CONFIRMED'):
    eid='evidence.'+name
    return {'version':1,'operation':'add','records':{
        'claims':[{'id':name,'statement':statement,'type':'technical_fact','status':status,
                   'evidence':[eid],'provenance':{'actor':'synthetic-test','method':'fixture-source'},
                   'last_verified':'2026-11-14' if status=='CONFIRMED' else None,'depends_on':[],'conflicts_with':[]}],
        'evidence':[{'id':eid,'type':'direct-technical','status':'active','source':'Fixture.cs',
                     'provenance':{'actor':'synthetic-test','method':'fixture-source'},
                     'captured_at':'2026-11-14T00:00:00Z','location':'Fixture.cs#L1',
                     'description':'Synthetic source fixture supports the statement.','substantiates':[name]}],
        'relationships':[]}}


def addition(name='synthetic.rule', statement='Synthetic basket preserves quantities.',status='CONFIRMED'):
    records=legacy_addition(name,statement,status)['records']
    return {'version':2,'operation':'batch','operations':[life.op('add',kind,r['id'],0,r)
            for kind,items in records.items() for r in items],'reason':'Synthetic review','source':None}


def legacy_fixture(root):
    base=Path(root)/'.ai'
    a=legacy_addition('synthetic.confirmed'); b=legacy_addition('synthetic.inferred','Synthetic alternative interpretation.','INFERRED')
    a['records']['claims'][0]['conflicts_with']=['synthetic.inferred']
    b['records']['claims'][0]['conflicts_with']=['synthetic.confirmed']
    b['records']['claims'][0]['depends_on']=['synthetic.confirmed']
    records={g:a['records'][g]+b['records'][g] for g in a['records']}
    records['relationships']=[{'id':'synthetic.conflict','type':'conflicts_with','from':'synthetic.confirmed',
                               'to':'synthetic.inferred','provenance':{'actor':'synthetic-test','method':'fixture'}},
                              {'id':'synthetic.dependency','type':'depends_on','from':'synthetic.inferred',
                               'to':'synthetic.confirmed','provenance':{'actor':'synthetic-test','method':'fixture'}}]
    groups={'claims':'knowledge/claims','evidence':'evidence','relationships':'knowledge/relationships'}
    for g,items in records.items():
        d=base/groups[g]; d.mkdir(parents=True,exist_ok=True)
        for i,item in enumerate(items): (d/f'{i}.json').write_text(json.dumps(item))
    state=base/'state'; state.mkdir()
    pending=legacy_addition('synthetic.pending','Synthetic pending item.')
    source=Path(root)/'Fixture.cs'
    source.write_bytes(b'Synthetic source fixture supports the statement.\n')
    proof='sha256:'+hashlib.sha256(source.read_bytes()).hexdigest()
    for value in (a,b,pending):
        value['records']['evidence'][0]['content_hash']=proof
    # The canonical files were written above; update them with the same sealed source proof.
    for i,record in enumerate(records['evidence']):
        (base/groups['evidence']/f'{i}.json').write_text(json.dumps(record))
    queue=[{'id':'legacy-pending','payload':pending,'status':'pending','history':[{'event':'captured','synthetic':True}]},
           {'id':'legacy-imported','payload':a,'status':'imported','history':[{'event':'imported','synthetic':True}]}]
    (state/'candidates.json').write_text(json.dumps(queue))
    (state/'population/plans').mkdir(parents=True)
    def seal(value):
        import hashlib
        value=dict(value)
        value['fingerprint']='sha256:'+hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()).hexdigest()
        return value
    plan=seal({'format':'population-plan-v1','synthetic':True,'records':records})
    pid=plan['fingerprint']
    (state/'population/plans'/f'{pid[7:]}.json').write_text(json.dumps(plan))
    transaction=state/'population/transactions'/pid[7:];transaction.mkdir(parents=True)
    journal=seal({'plan':pid,'state':'COMMITTED','installed':6,'attempt':1,
                  'history':[{'state':'COMMITTED','at':'2026-11-14T00:00:00Z'}]})
    (transaction/'journal.json').write_text(json.dumps(journal))
    from knowledge.core.validation import MANIFEST
    (base/'manifest.yaml').write_text(json.dumps(MANIFEST))
    import shutil
    from knowledge.core.store import SCHEMAS
    shutil.copytree(SCHEMAS,base/'schema')
    return records,queue


def git(root,*args):
    return subprocess.check_output(['git','-C',str(root),*args],stderr=subprocess.DEVNULL,text=True,timeout=30).strip()


def fixture(root):
    for name in ('Core','Api','Tests'):
        d=root/name;d.mkdir()
        (d/(name+'.csproj')).write_text('<Project Sdk="Microsoft.NET.Sdk">\n<PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>\n</Project>\n')
    (root/'Core/ExternalManagement.cs').write_text('public interface IExternalManagement {}\npublic class ExternalManagement : IExternalManagement {}\n')
    (root/'Api/Program.cs').write_text('services.AddScoped<IExternalManagement, ExternalManagement>();\napp.MapGet("/em", () => "EM");\nservices.AddDbContext<AppContext>();\n')
    (root/'Tests/Independent.cs').write_text('public class Independent {}\n')
    (root/'README.md').write_text('Synthetic fixture; not production or external deployment evidence.\n')
    (root/'Api/appsettings.json').write_text(json.dumps({'ExternalManagement':{'Endpoint':'https://synthetic.invalid/em'},'Independent':{'Label':'EM historical logs'}}))
    git(root,'init');git(root,'config','core.autocrlf','false');git(root,'config','core.fsmonitor','false');git(root,'config','user.email','synthetic@example.invalid');git(root,'config','user.name','Synthetic')
    git(root,'add','.');git(root,'commit','-m','synthetic before')


def initialized(root):
    s=Store(root);s.init();return s


def approve(s):
    p=s.prepare();assert p['ok'],p
    s.apply(p['fingerprint'],p['fingerprint']);s.acknowledge(p['fingerprint']);return p['fingerprint']
