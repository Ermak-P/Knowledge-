"""Background source lesson verification against trusted immutable Git blobs."""
from pathlib import PurePosixPath
import hashlib,re
from knowledge.shared import operations,source_reader,lifecycle as life
from knowledge.shared.discovery_source import primary_blobs
from knowledge.shared.util import digest,require,normalized
from .discovery import source_ref,unchanged
from .domain import bounded_text,integer


def normalize(value):
    require(isinstance(value,dict) and set(value)=={'path','line','anchor','statement','hashes'},'invalid-source-lesson')
    path=bounded_text(value['path'],512)
    require(not PurePosixPath(path).is_absolute() and '\\' not in path and ':' not in path and all(p not in ('','.','..') for p in path.split('/')) and path.endswith(('.cs','.csproj','.props','.targets')),'invalid-source-lesson-path')
    hashes=value['hashes'];require(isinstance(hashes,list) and 1<=len(hashes)<=2 and all(isinstance(h,str) and re.fullmatch('sha256:[0-9a-f]{64}',h) for h in hashes),'invalid-source-lesson-hash')
    statement=operations.clean_text(bounded_text(value['statement'],500,multiline=True));anchor=bounded_text(value['anchor'].strip() if isinstance(value['anchor'],str) else value['anchor'],1000)
    operations.reject_secrets(anchor)
    return {'path':path,'line':integer(value['line'],1,10000000),'anchor':anchor,'statement':statement,'hashes':sorted(set(hashes))}


def build(config,snapshot,value):
    from .discovery import source_ref
    root,ref,revision=source_ref({k:config[k] for k in ('root','ref')})
    require(unchanged({'root':str(root),'ref':ref},snapshot),'lesson-primary-refresh-required')
    path=value['path'];entry=snapshot['files'].get(path)
    require(entry and entry.get('hash') in value['hashes'] and entry.get('status')=='not-analyzed','lesson-not-in-primary-source')
    raw=next(primary_blobs(root,{path:entry}))[1]
    require('sha256:'+hashlib.sha256(raw).hexdigest()==entry['hash'],'lesson-not-in-primary-source')
    text,metadata=source_reader.read(root,path,entry,snapshot['policy'],raw=raw);lines=text.splitlines();line=value['line']
    require(not metadata['partial'] and line<=len(lines) and lines[line-1].strip()==value['anchor'],'lesson-evidence-unverified')
    identifier='lesson.'+digest(['server-source-lesson-v1',normalized(value['statement'])])[:32]
    eid='evidence.'+digest([identifier,path,entry['hash'],line,value['anchor']]);provenance={'actor':'knowledge-dsh-review','method':'dsh-reviewed-source-v1'}
    proof=dict(id=eid,type='direct-technical',status='active',source=path,location=path+'#L'+str(line),content_hash=entry['hash'],description=value['anchor'],substantiates=[identifier],captured_at=snapshot['captured_at'],provenance=provenance)
    claim=dict(id=identifier,statement=value['statement'],type='technical_fact',status='INFERRED',evidence=[eid],provenance=provenance,last_verified=None,depends_on=[],conflicts_with=[])
    return life.batch([life.op('add','evidence',eid,0,proof),life.op('add','claims',identifier,0,claim)],'Independently review source lesson before publication',{'identity':snapshot['identity'],'revision':revision,'kind':'primary-commit'})
