"""Read and validate historical instruction transfers; never resume or mutate them."""
from . import operations as op
from .util import digest,loads,require

PREFIX='operational-transfer:'
PHASES={'prepared','target-saved','source-retired','completed','conflict'}
def validate(value,key=None):
    require(isinstance(value,dict) and value.get('version')==1 and value.get('phase') in PHASES,'corrupt-instruction-transfer')
    require(value.get('seal')==digest({k:v for k,v in value.items() if k!='seal'}),'corrupt-instruction-transfer')
    require(value['from']['scope'] in op.SCOPES and value['to']['scope'] in op.SCOPES and value['from']['scope']!=value['to']['scope'],'corrupt-instruction-transfer')
    require(not key or key==PREFIX+value['id'],'corrupt-instruction-transfer')
    return value


def intents(root):
    store=op.OperationalStore(root)
    if not store.path.exists():return []
    with store.connection() as db:
        return [validate(loads(v),k) for k,v in db.execute('SELECT key,value FROM metadata WHERE key LIKE ?', (PREFIX+'%',))]


def record(root,side,shared):
    return next((r for r in op.OperationalStore(root,side['scope'],shared).records()['records'] if r['id']==side['id']),None)


def pending(root,action,shared=None):
    result=[]
    for value in intents(root):
        if value['phase']=='completed':continue
        source=record(root,value['from'],shared);target=record(root,value['to'],shared)
        records=[r for r in (source,target) if r and r['status'] in ('active','unbound')]
        trigger=(value['payload'].get('binding') or {}).get('trigger') or value['payload'].get('intent_trigger')
        if records and (not trigger or op.matches(trigger,action)):
            result.append({'id':value['id'],'phase':value['phase'],'from':value['from'],'to':value['to']})
    return result
