"""Server and DBA tools. Secrets are taken from the environment, not argv."""
import argparse
import logging
import os
import sys
import time
import threading
from knowledge.shared.util import KnowledgeError, emit_json, loads, require
from .mssql import SqlServer
from .http import Server


def run_worker(db,configs,*,once=False,sleep=time.sleep,stop=None):
    failures=0
    next_compaction=0
    while stop is None or not stop.is_set():
        try:
            if stop is not None and not db._schema_ready:
                sleep(1);continue  # bootstrap RPC has not committed schema yet
            worked=db.work_once()
            source_worked=db.source_work_once(configs) if configs else False
            if configs:
                from .background import run_once
                source_worked=run_once(db,configs) or source_worked
            failures=0
            if not once and time.monotonic()>=next_compaction:
                next_compaction=time.monotonic()+60
                db.compact_jobs()
            if once:
                emit_json({'processed':worked or source_worked})
                return
            if not (worked or source_worked):
                sleep(1)
        except Exception as exc:
            if once:
                raise
            # Failed DB transaction is rolled back; the worker remains alive
            # across transient errors. Log only the exception type.
            failures+=1
            logging.warning('Knowledge worker operation failed (%s)',type(exc).__name__)
            sleep(min(30,2**min(failures,5)))


def main():
    parser=argparse.ArgumentParser(prog='knowledge-server')
    commands=parser.add_subparsers(dest='command',required=True)
    commands.add_parser('enable-snapshot-reads')
    diagnostics=commands.add_parser('diagnostics')
    diagnostics.add_argument('--plans',action='store_true')
    diagnostics.add_argument('--json-sizes',action='store_true',help='Scan JSON/archive columns on a test copy (potentially expensive)')
    diagnostics.add_argument('--interval',type=int,default=0)
    p=commands.add_parser('provision')
    for field in ('organization','project','principal'):
        p.add_argument('--'+field,required=True)
    p.add_argument('--role',choices=['reader','contributor','reviewer','admin'],required=True)
    p.add_argument('--days',type=int,default=30)
    p.add_argument('--organization-admin',action='store_true')
    commands.add_parser('revoke')
    p=commands.add_parser('revoke-principal')
    p.add_argument('--principal',required=True)
    p=commands.add_parser('serve')
    p.add_argument('--port',type=int,default=8765)
    p.add_argument('--max-connections',type=int,default=32)
    p.add_argument('--sources',help='Trusted project mapping; starts the durable source/semantic worker')
    p=commands.add_parser('worker')
    p.add_argument('--once',action='store_true')
    p.add_argument('--sources',help='Trusted server-side JSON project-to-checkout mapping')
    commands.add_parser('compact-jobs')
    p=commands.add_parser('rpc')
    p.add_argument('--project',required=True)
    p.add_argument('--action',required=True)
    args=parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    try:
        db=SqlServer(os.environ.get('KNOWLEDGE_MSSQL'),snapshot_reads=os.environ.get('KNOWLEDGE_SNAPSHOT_READS')=='1')
        token=os.environ.get('KNOWLEDGE_TOKEN','')
        init_token=os.environ.get('KNOWLEDGE_INIT_TOKEN')
        # Only the authenticated /knowledge-init RPC may bootstrap an empty DB.
        if args.command!='serve' or not init_token:
            db.check_schema()
        configs={}
        if args.command in ('serve','worker') and args.sources:
            from pathlib import Path
            from .initialization import configured_sources
            configs=configured_sources(loads(Path(args.sources).read_text(encoding='utf-8')))
        if args.command=='serve' and init_token:
            # Existing schemas still need to be readable; only a genuinely
            # empty database may wait for /knowledge-init.
            try:db.check_schema()
            except KnowledgeError as exc:
                if exc.code!='knowledge-schema-not-initialized':raise
        if args.command=='enable-snapshot-reads':
            db.enable_snapshot_reads();emit_json({'ok':True,'snapshot_isolation':'enabled'})
        elif args.command=='diagnostics':
            from .diagnostics import report
            require(args.interval==0 or args.interval>=10,'invalid-diagnostics-interval')
            require(not (args.json_sizes and args.interval),'json-size-scan-requires-one-shot')
            while True:
                emit_json(report(db,plans=args.plans,json_sizes=args.json_sizes))
                if not args.interval:break
                time.sleep(args.interval)
        elif args.command=='provision':
            # A DBA invokes it on a trusted console. Treat returned secret as
            # sensitive; do not redirect stdout to logs.
            emit_json({'token':db.provision(args.organization,args.project,args.principal,args.role,args.days,args.organization_admin)})
        elif args.command=='revoke':
            require(bool(token),'missing-token')
            db.revoke(token)
        elif args.command=='revoke-principal':
            db.revoke_principal(args.principal)
        elif args.command=='serve':
            require(1<=args.port<=65535 and 1<=args.max_connections<=128,'invalid-server-options')
            with Server(('127.0.0.1',args.port),db,args.max_connections,os.environ.get('KNOWLEDGE_METRICS_TOKEN'),init_token,configs) as server:
                stop=threading.Event()
                worker=threading.Thread(target=run_worker,args=(db,configs),kwargs={'stop':stop,'sleep':stop.wait},daemon=True,name='knowledge-worker')
                if configs:worker.start()
                try:server.serve_forever()
                finally:stop.set()
        elif args.command=='worker':
            run_worker(db,configs,once=args.once)
        elif args.command=='compact-jobs':
            emit_json({'compacted':db.compact_jobs()})
        elif args.command=='rpc':
            emit_json(db.execute(token,args.project,args.action,loads(sys.stdin.read(2*1024*1024+1))))
        return 0
    except KeyboardInterrupt:
        return 0
    except KnowledgeError as exc:
        emit_json({'ok':False,'error':exc.code})
        return 1
    except Exception as exc:
        logging.error('Knowledge server command failed (%s)',type(exc).__name__)
        return 1


if __name__=='__main__':
    raise SystemExit(main())
