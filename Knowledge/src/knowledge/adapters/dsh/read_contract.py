"""Shared bounded readonly response contract, independent of MCP transport."""
from ...core.access import consumer_scope
from ...core.util import KnowledgeError, canonical_json, require
from ...core.read_metrics import span


def bounded_text(value,max_bytes=16000):
    with span('serialization'):
        if type(max_bytes) is not int or not 256<=max_bytes<=1000000:
            value={'ok':False,'error':'invalid-byte-budget','details':{'argument':'max_bytes','minimum':256,'maximum':1000000}}
        elif len(canonical_json(value).encode())>max_bytes:
            if value.get('ok') is False and value.get('error'):
                value={'ok':False,'error':value['error'],'details_truncated':True}
            else:
                value={'ok':False,'error':'response-budget-exceeded','partial':True,
                       'next_action':'Reduce the diagnostic page size. Observe durable mutation status before retrying.'}
        return canonical_json(value)


def run(fn,workspace,max_bytes,consumer=True):
    try:
        require(type(max_bytes) is int and 256<=max_bytes<=1000000,'invalid-byte-budget')
        with consumer_scope(consumer):
            return fn(workspace)
    except (KnowledgeError,OSError,ValueError,TypeError,KeyError,TimeoutError) as error:
        value={'ok':False,'error':'backend-permission-denied' if isinstance(error,PermissionError) else getattr(error,'code','project-or-filesystem-error'),'details':getattr(error,'details',None)}
        if value['error']=='knowledge-absent':
            value['details']={'next_action':'Select a project with an existing Knowledge database or ask a maintainer to initialize it.'}
        return value


def context(root,task,max_bytes=16000,max_items=10,include_unconfirmed=False,source_paths=None,primary=False,role=None,known=None,use_dictionary=False):
    from ...core.store import Store
    if role is None and known is None and not use_dictionary:
        return Store(root).context(task,max_bytes,max_items,include_unconfirmed,
                                   source_paths=() if source_paths is None else source_paths,primary=primary)
    from ...core.context_profile import deliver
    return deliver(Store(root),task,max_bytes,max_items,include_unconfirmed,
                   () if source_paths is None else source_paths,primary,role,known,use_dictionary)
