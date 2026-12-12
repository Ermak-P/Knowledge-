"""Read and validate historical instruction transfers; never resume or mutate them."""
from . import operations as op
from .util import digest,loads,require

PREFIX='operational-transfer:'
PHASES={'prepared','target-saved','source-retired','completed','conflict'}
def validate(value,key=None):
    require(isinstance(value,dict) and value.get('version')==1 and isinstance(value.get('phase'),str)
            and value['phase'] in PHASES,'corrupt-instruction-transfer')
    require(value.get('seal')==digest({k:v for k,v in value.items() if k!='seal'}),'corrupt-instruction-transfer')
    require(isinstance(value.get('id'),str) and bool(value['id']),'corrupt-instruction-transfer')
    for side in ('from','to'):
        entry=value.get(side)
        require(isinstance(entry,dict) and entry.get('scope') in op.SCOPES
                and isinstance(entry.get('id'),str) and bool(entry['id']),'corrupt-instruction-transfer')
    require(value['from']['scope']!=value['to']['scope'],'corrupt-instruction-transfer')
    payload=value.get('payload')
    require(isinstance(payload,dict),'corrupt-instruction-transfer')
    binding=payload.get('binding')
    require(binding is None or isinstance(binding,dict),'corrupt-instruction-transfer')
    for trigger in ((binding or {}).get('trigger'),payload.get('intent_trigger')):
        require(trigger is None or (isinstance(trigger,dict) and set(trigger)=={'tool','name'}
                and all(isinstance(v,str) for v in trigger.values())),'corrupt-instruction-transfer')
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
