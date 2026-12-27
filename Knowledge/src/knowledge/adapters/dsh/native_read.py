"""One-shot readonly transport for native DSH tools; the MCP adapter owns the contract."""
import argparse
import asyncio
import json
import sys

from time import perf_counter
from ...core.read_metrics import span,active
from ...core.tool_help import READ_TOOLS

# Keep in sync with dsh/read-pool.js. Only exact, readonly canonical handlers
# may reuse structural views; instructions/capabilities and writes never do.
POOLED_READ_TOOLS = frozenset({
    'knowledge_context', 'knowledge_get_claim', 'knowledge_get_evidence',
    'knowledge_symbols', 'knowledge_impact', 'knowledge_tests',
    'knowledge_traceability', 'knowledge_decisions', 'knowledge_overlay',
    'knowledge_dictionary', 'knowledge_architecture', 'knowledge_runtime',
    'knowledge_gaps',
})
assert POOLED_READ_TOOLS <= READ_TOOLS


def pooled_request(request):
    return (isinstance(request,dict) and set(request)=={'tool','arguments'}
            and isinstance(request['tool'],str) and request['tool'] in POOLED_READ_TOOLS
            and isinstance(request['arguments'],dict))


async def catalog(root):
    from .mcp import create_server
    server = create_server(root, mode='readonly')
    return [tool.model_dump(include={'name', 'description', 'inputSchema'})
            for tool in await server.list_tools()]


async def call(root, request):
    with span('mcp_load'):
        from .mcp import create_server, result
    if (not isinstance(request, dict) or set(request) != {'tool', 'arguments'}
            or not isinstance(request['tool'], str) or not isinstance(request['arguments'], dict)):
        return result({'ok': False, 'error': 'invalid-tool-arguments'})
    if request['tool'] not in READ_TOOLS:
        return result({'ok': False, 'error': 'knowledge-readonly'})
    with span('mcp_registration'):
        server=create_server(root,mode='readonly',primary_context=True)
    return await server.call_tool(request['tool'],request['arguments'])


def strict_context(request):
    """Only exactly typed input uses the fast route; all other requests use
    the MCP validator (including its error shape and coercion behavior)."""
    if not isinstance(request,dict) or set(request)!={'tool','arguments'} or request['tool']!='knowledge_context':return False
    args=request['arguments']
    if not isinstance(args,dict) or not isinstance(args.get('task'),str):return False
    allowed={'task','max_bytes','max_items','include_unconfirmed','source_paths','role','known','use_dictionary'}
    if set(args)-allowed:return False
    paths=args.get('source_paths')
    return (type(args.get('max_bytes',16000)) is int and type(args.get('max_items',10)) is int
            and type(args.get('include_unconfirmed',False)) is bool and type(args.get('use_dictionary',False)) is bool
            and (args.get('role') is None or isinstance(args['role'],str))
            and (args.get('known') is None or isinstance(args['known'],dict) and all(isinstance(k,str) and isinstance(v,str) for k,v in args['known'].items())) and
            (paths is None or (isinstance(paths,list) and all(isinstance(p,str) for p in paths))))


def dispatch(root,request,*,force_mcp=False):
    from . import read_contract as contract
    if not force_mcp and strict_context(request):
        from ...core.read_snapshot import native_cache
        args=request['arguments'];budget=args.get('max_bytes',16000)
        with native_cache():
            value=contract.run(lambda r:contract.context(r,**args,primary=True),root,budget)
        return contract.bounded_text(value,budget)
    # Keep MCP argument validation and output shaping even on the optimized
    # engineering path. The context-local cache affects only canonical SQL.
    from contextlib import nullcontext
    from ...core.read_snapshot import native_cache
    with native_cache() if not force_mcp and pooled_request(request) else nullcontext():
        with span('mcp_transport'):
            return asyncio.run(call(root,request)).content[0].text


def bundle(root,request,*,force_mcp=False):
    if isinstance(request,dict) and set(request)=={'tool','arguments','rules_task'} and request['tool']=='knowledge_context':
        from . import read_contract as contract
        from ...core.session_knowledge import rules
        from ...core.store import Store
        task=request['rules_task']
        with span('rules'):
            value=contract.run(lambda r:rules(Store(r),{'task':task}),root,16000)
        response=dispatch(root,{k:request[k] for k in ('tool','arguments')},force_mcp=force_mcp)
        # The context's byte budget applies to the original tool response,
        # not these private host-only fields.
        return json.dumps({'ok':True,'response':response,'rules':value.get('rules'),
                           'rules_state':value.get('state','FAILED'),
                           **({'rules_diagnostics':value['rules_diagnostics']} if 'rules_diagnostics' in value else {})},ensure_ascii=False)
    return dispatch(root,request,force_mcp=force_mcp)

def worker(root, profile=False):
    """Fixed-root, serial, readonly NDJSON reader under the DSH process owner."""
    from ...core.read_snapshot import ReadSnapshot
    from ...core.util import emit_json
    cache=ReadSnapshot(durable=True)
    while True:
        raw=sys.stdin.buffer.readline(65537)
        if not raw:return
        if len(raw)>65536 or not raw.endswith(b'\n'):
            # No partial frame or unbounded buffer is consumed.
            return
        try:
            frame=json.loads(raw)
            if set(frame)!={'id','request'} or type(frame['id']) is not int:
                return
            request=frame['request']
        except (ValueError,TypeError):
            return
        start=perf_counter()
        metrics={} if profile else None
        token=active.set(metrics)
        try:
            # Cache activation is private to the worker, never an RPC option.
            from contextlib import nullcontext
            args={k:request[k] for k in ('tool','arguments')} if isinstance(request,dict) and set(request)=={'tool','arguments','rules_task'} else request
            with cache.activate() if pooled_request(args) else nullcontext():
                response=bundle(root,request)
            result={'id':frame['id'],'response':response}
            if profile:
                result['profile']={'phase':'knowledge-read','elapsed_ms':round((perf_counter()-start)*1000,3),
                                   'input_bytes':len(raw),'output_bytes':len(response.encode('utf-8')),'timings':metrics}
            emit_json(result)
        finally:
            active.reset(token)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True)
    parser.add_argument('--catalog', action='store_true')
    parser.add_argument('--worker', action='store_true')
    parser.add_argument('--profile', action='store_true')
    parser.add_argument('--mcp', action='store_true',help='Benchmark/reference MCP transport')
    args = parser.parse_args()
    if args.worker:
        worker(args.root,args.profile)
        return
    if args.catalog:
        print(json.dumps(asyncio.run(catalog(args.root)), ensure_ascii=False, indent=2))
        return
    start=perf_counter()
    metrics={} if args.profile else None
    token=active.set(metrics)
    try:
        raw=sys.stdin.buffer.read(65537)
        try:
            if len(raw)>65536:raise ValueError('request too large')
            request=json.loads(raw)
        except (ValueError,UnicodeError):
            request=None
        response=bundle(args.root,request,force_mcp=args.mcp)
        print(response)
        if metrics is not None:
            print(json.dumps({'phase':'knowledge-read','elapsed_ms':round((perf_counter()-start)*1000,3),
                              'input_bytes':len(raw),'output_bytes':len(response.encode('utf-8')),
                              'timings':metrics}),file=sys.stderr)
    finally:active.reset(token)


if __name__ == '__main__':
    main()
