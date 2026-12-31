"""All fixture statements/history are synthetic, never production records."""
import hashlib
import json
import subprocess
from pathlib import Path
from knowledge.shared import lifecycle as life


def record_addition(name='synthetic.rule', statement='Synthetic basket preserves quantities.',status='CONFIRMED'):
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
    records=record_addition(name,statement,status)['records']
    return {'version':2,'operation':'batch','operations':[life.op('add',kind,r['id'],0,r)
            for kind,items in records.items() for r in items],'reason':'Synthetic review','source':None}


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
