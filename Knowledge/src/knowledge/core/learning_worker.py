"""Fixed-root, bounded line protocol for DSH learning; no retained SQLite state."""
import sys
from time import perf_counter
from .util import KnowledgeError, canonical_json, loads, require
from .read_metrics import active

COMMANDS={'scan','session-review-sources','session-review-ack','memory-learn','confluence-collect'}
LIMIT=65536


def dispatch(args, execute, request=None):
    start=perf_counter();metrics={};token=active.set(metrics if args.profile_learning else None)
    try:
        try:
            if request is None:result=execute(args)
            else:
                # The worker owns argv and request bytes, not global process routing.
                args.worker_input=request
                result=execute(args)
        except (KnowledgeError,OSError,TypeError,KeyError,ValueError) as error:
            result={'ok':False,'error':getattr(error,'code','input-or-filesystem-error'),'details':getattr(error,'details',None)}
        if args.profile_learning:
            result['learning_profile']={'elapsed_ms':round((perf_counter()-start)*1000,3),'timings':metrics}
        return result
    finally:active.reset(token)


def main():
    import argparse
    from .cli import parser, execute
    p=argparse.ArgumentParser();p.add_argument('--root',required=True);a=p.parse_args()
    inventory_cache={}
    for raw in iter(lambda:sys.stdin.buffer.readline(LIMIT+1),b''):
        if len(raw)>LIMIT or not raw.endswith(b'\n'):return 1
        try:
            frame=loads(raw.decode());request=frame['request'];command=request['command']
            require(type(frame['id']) is int and command in COMMANDS,'invalid-learning-worker-request')
            flags=[]
            if command=='scan':
                flags=['--automatic','--max-files','25','--total-files',str(request['total_files']),
                       '--scan-budget-ms',str(request['budget_ms']),'--remote-interval-ms',str(request['interval_ms'])]
            elif command=='memory-learn':flags=['--native-review']
            args=parser().parse_args([command,'--root',a.root,*(['--profile-learning'] if request.get('profile') else []),*flags])
            args.inventory_cache=inventory_cache
            result=dispatch(args,execute,canonical_json(request.get('payload')))
            print(canonical_json({'id':frame['id'],'response':canonical_json(result)}),flush=True)
        except (KnowledgeError,ValueError,TypeError,KeyError,OSError):return 1
    return 0


if __name__=='__main__':sys.exit(main())
