import argparse
import sys
from pathlib import Path
from .. import __version__
from .store import Store
from .util import loads, emit_json, KnowledgeError, read_text, fit_read_response


def parser():
    p=argparse.ArgumentParser(description='Knowledge: explicit project-local evidence store')
    p.add_argument('command',choices=['version','init','validate','submit','prepare','apply','acknowledge','context','lookup','status','status-summary','confluence-collect','confluence-source-status','recover','export','migrate-preview','migrate-apply','restore-legacy','upgrade-preview','upgrade-apply','scan','scan-status','reconcile','review','history','memory-teach','memory-learn','session-context','session-rules','session-review-sources','session-review-ack','manual-init','manual-update','auto-update','prime-context','primary-check','repository-bind-preview','repository-bind-apply','lesson-review-preview','lesson-review-submit','lesson-review-inventory','memory-lookup','memory-inspect','memory-history','memory-retire','semantic-index','semantic-symbols','semantic-navigation','engineering-manage','engineering-archive','test-results','impact','test-knowledge','traceability','decisions','overlay','dictionary','architecture','runtime-knowledge','gaps','evaluate','runtime-import'])
    p.add_argument('--root',required=True)
    p.add_argument('--profile-learning',action='store_true')
    p.add_argument('--input',type=Path)
    p.add_argument('--native-review',action='store_true',help='Attribute reviewed learning to the standalone DSH plugin')
    p.add_argument('--plan')
    p.add_argument('--approve')
    p.add_argument('--task')
    p.add_argument('--kind',choices=['claims','evidence','relationships'],default='claims')
    p.add_argument('--id')
    p.add_argument('--max-bytes',type=int,default=16000)
    p.add_argument('--max-items',type=int,default=10)
    p.add_argument('--include-unconfirmed',action='store_true')
    p.add_argument('--destination')
    p.add_argument('--scan-id')
    p.add_argument('--max-files',type=int,default=50)
    p.add_argument('--total-files',type=int)
    p.add_argument('--scan-budget-ms',type=int)
    p.add_argument('--remote-interval-ms',type=int,default=0)
    p.add_argument('--base')
    p.add_argument('--head')
    p.add_argument('--retry-blocked',action='store_true')
    p.add_argument('--incremental',action='store_true')
    p.add_argument('--automatic',action='store_true',help='Scan exact changes without preparing or applying knowledge')
    p.add_argument('--restart',action='store_true')
    p.add_argument('--force-repack',action='store_true',help='Run full lossless compaction during manual-update even on unchanged storage')
    p.add_argument('--disposition',choices=['pending','rejected','deferred'])
    p.add_argument('--reason')
    p.add_argument('--decision',choices=['confirm','reject'])
    p.add_argument('--shared-root')
    p.add_argument('--scope',choices=['project','shared'],default='project')
    p.add_argument('--expected-revision',type=int)
    p.add_argument('--solution')
    p.add_argument('--configuration',choices=['Debug','Release'],default='Debug')
    p.add_argument('--target',default='net10.0')
    p.add_argument('--analyzer')
    p.add_argument('--semantic-request',action='store_true',help=argparse.SUPPRESS)
    p.add_argument('--semantic-timeout',type=int,default=600)
    p.add_argument('--evaluated',action='store_true',help='Explicitly evaluate trusted clean checkout MSBuild inputs (no restore or build targets)')
    p.add_argument('--semantic-scope',choices=['primary','working'],default='primary')
    p.add_argument('--source-paths',nargs='+')
    p.add_argument('--decision-status',choices=['active','proposed','retired','superseded','all'],default='active')
    p.add_argument('--include-history',action='store_true')
    p.add_argument('--project')
    p.add_argument('--source-path')
    p.add_argument('--direction',choices=['both','incoming','outgoing'],default='both')
    p.add_argument('--depth',type=int,default=2)
    p.add_argument('--cursor',help='Version-bound knowledge gaps continuation')
    return p


def session_input(a,limit=65536):
    if hasattr(a,'worker_input'):
        raw=a.worker_input
    else:raw=read_text(a.input) if a.input else sys.stdin.buffer.read(limit+1).decode('utf-8')
    if len(raw.encode('utf-8'))>limit:raise KnowledgeError('memory-input-too-large')
    return loads(raw)


def confluence_source_status(a):
    from . import confluence
    from .access import require_maintainer
    from .util import require
    require_maintainer()
    value=session_input(a)
    require(isinstance(value,dict) and set(value)=={'action','request'}
            and value['action'] in ('confirm_deleted','confirm_restored')
            and isinstance(value['request'],dict),'invalid-confluence-source-status-request')
    return confluence.dispatch(Store(a.root),value['action'],value['request'])


def confluence_collect(a):
    from . import confluence
    from .access import require_maintainer
    from .util import require
    require_maintainer()
    value=session_input(a,20*1024*1024)
    require(isinstance(value,dict) and set(value)=={'action','request'} and
            value['action'] in ('register_snapshot','inventory','snapshot','observe','analyze','resume_analysis','related','analysis_queue','analysis_outcome','capture_failure')
            and isinstance(value['request'],dict),'unsupported-confluence-collection-action')
    if value['action']!='register_snapshot':
        from .util import canonical_json
        require(len(canonical_json(value).encode('utf-8'))<=65536,'memory-input-too-large')
    store=Store(a.root)
    require(store.path.is_file(),'knowledge-absent')
    return {'ok':True,'state':'COMPLETED','result':confluence.dispatch(store,value['action'],value['request'])}


def status_summary(a):
    from .status_summary import inspect
    return inspect(a.root)


def session_request(a):
    from .access import consumer_scope
    from . import session_knowledge
    with consumer_scope():
        store=Store(a.root)
        value=session_input(a)
        if a.command=='session-context':return session_knowledge.context(store,value)
        if a.command=='session-rules':return session_knowledge.rules(store,value)
        return session_knowledge.review_sources(store,value)


def memory_command(a):
    from . import operations as op
    if a.command=='memory-inspect':
        from .transfers import intents
        return {'ok':True,**op.OperationalStore(a.root,a.scope,a.shared_root).records(),'transfers':intents(a.root)}
    if a.command=='memory-history':return {'ok':True,'history':op.OperationalStore(a.root,a.scope,a.shared_root).history(a.id)}
    if a.command=='memory-retire':return op.retire(a.root,a.id,scope=a.scope,shared=a.shared_root,expected_revision=a.expected_revision)
    value=session_input(a)
    if a.command=='memory-learn':
        from .learning import learn
        return learn(Store(a.root),value,native=a.native_review)
    if a.command=='memory-teach':
        if not isinstance(value,dict) or set(value)-{'text','source','binding','applicability'}:
            raise KnowledgeError('unsupported-memory-teaching-field')
        return op.teach(a.root,value['text'],value['source'],scope=a.scope,shared=a.shared_root,binding=value.get('binding'),applicability=value.get('applicability'),identifier=a.id,expected_revision=a.expected_revision)
    return op.lookup(a.root,value['action'],value.get('environment',{}),shared=a.shared_root,max_items=a.max_items,max_bytes=a.max_bytes)


def runtime_import(a):
    from .engineering_intelligence import import_runtime
    from .util import require
    value={'path':a.input} if a.input else session_input(a)
    require(isinstance(value,dict) and set(value)=={'path'},'invalid-runtime-import-request')
    return import_runtime(Store(a.root),value['path'])


def knowledge_read(a):
    from . import engineering_intelligence as ei, feature_overlay
    from .access import consumer_scope
    store=Store(a.root)
    if a.command=='evaluate':
        from .knowledge_evaluation import measure
        return measure(store,session_input(a,1024*1024))
    limits={'max_items':a.max_items,'max_bytes':a.max_bytes}
    with consumer_scope():
        if a.command=='overlay':return feature_overlay.overlay(store,a.task or '',**limits)
        if a.command=='dictionary':return ei.dictionary(store,a.task or '',history=a.include_history,**limits)
        if a.command=='runtime-knowledge':return ei.runtime(store,a.task or '',**limits)
        config={'configuration':a.configuration,'target':a.target,'solution':a.solution,**limits}
        if a.command=='architecture':return ei.architecture(store,a.task or '',scope=a.semantic_scope,**config)
        return ei.gaps(store,a.task or '',cursor=a.cursor,**config)


def engineering_command(a):
    from . import engineering_records as er, engineering_analysis as ea
    from .access import consumer_scope
    store=Store(a.root)
    if a.command=='engineering-manage':return er.manage(store,session_input(a))
    if a.command=='engineering-archive':return er.archive(store,session_input(a))
    if a.command=='test-results':
        if a.input:return ea.import_results(store,a.input,a.head,a.solution,a.configuration,a.target)
        request=session_input(a)
        from .util import require
        require(isinstance(request,dict) and set(request)=={'path','revision','solution','configuration','target'},'invalid-test-run-request')
        return ea.import_results(store,request['path'],request['revision'],request['solution'],request['configuration'],request['target'])
    with consumer_scope():
        limits={'max_items':a.max_items,'max_bytes':a.max_bytes}
        if a.command=='traceability':return er.trace(store,a.task or '',include_history=a.include_history,**limits)
        if a.command=='decisions':return er.decisions(store,a.task or '',status=a.decision_status,history=a.include_history,**limits)
        settings={'configuration':a.configuration,'target':a.target,'solution':a.solution,'scope_kind':a.semantic_scope,**limits}
        if a.command=='impact':return ea.impact(store,a.task,a.source_paths,a.base,a.head,depth=a.depth,**settings)
        return ea.test_knowledge(store,a.task or '',**settings)


def semantic_navigation(a):
    from .semantic_navigation import capture
    return capture(Store(a.root),session_input(a))


def semantic_command(a):
    from . import semantic_index
    from .access import consumer_scope
    if a.command=='semantic-index':
        value=session_input(a) if a.input or a.semantic_request else {
            'analyzer':a.analyzer,'solution':a.solution,'configuration':a.configuration,
            'target':a.target,'timeout':a.semantic_timeout,'evaluated':a.evaluated,'scope':a.semantic_scope}
        return semantic_index.build(Store(a.root),value)
    with consumer_scope():
        return semantic_index.query(Store(a.root),a.task,configuration=a.configuration,target=a.target,
            solution=a.solution,project=a.project,source_path=a.source_path,direction=a.direction,
            depth=a.depth,max_items=a.max_items,max_bytes=a.max_bytes,scope_kind=a.semantic_scope)


def repository_command(a, store):
    from . import repository_binding
    if a.command=='repository-bind-preview':return repository_binding.enrollment_preview(store)
    return repository_binding.enroll(store,a.approve)


def lesson_command(a, store, life):
    from . import lesson_review
    if a.command=='lesson-review-inventory':
        from .trust import MODEL_METHODS
        with store.canonical_connection() as db:
            items=[{'id':r['id'],'revision':r['revision'],'status':'INFERRED','stored_status':r['record']['status'],'method':r['record']['provenance']['method']}
                   for r in life.latest(db).values() if r['kind']=='claims' and r['lifecycle']=='active' and r['record']['provenance']['method'] in MODEL_METHODS]
        return {'ok':True,'claims':items,'count':len(items)}
    args=(store,a.id,a.expected_revision,a.decision,a.reason)
    if a.command=='lesson-review-preview':return lesson_review.preview(*args)
    return lesson_review.submit(*args,a.approve)


def automatic_scan(a, store, discovery):
    if a.command!='scan' or a.scan_id or a.base or a.head or a.restart or a.incremental or a.retry_blocked:
        raise KnowledgeError('automatic-scan-controls-conflict')
    result=discovery.automatic_scan(store,a.max_files,total_files=a.total_files,time_budget_ms=a.scan_budget_ms,remote_interval_ms=a.remote_interval_ms,inventory_cache=getattr(a,'inventory_cache',None))
    if a.input:
        from .learning import project_rules
        raw=read_text(a.input)
        if len(raw)>65536:raise KnowledgeError('memory-input-too-large')
        value=loads(raw)
        if not isinstance(value,dict) or set(value)!={'task'}:raise KnowledgeError('invalid-learning-task')
        result['project_rules']=project_rules(a.root,value['task'])
    return result


def migration_command(a):
    from . import migration
    if a.command=='migrate-preview':
        return migration.preview(a.root)
    if a.command=='migrate-apply':
        return migration.apply(a.root,a.approve)
    return migration.restore_legacy(a.root,a.destination)


def store_command(a):
    store=Store(a.root)
    from . import lifecycle as life, discovery
    if a.command.startswith('repository-bind-'):
        return repository_command(a, store)
    if a.command.startswith('lesson-review-'):
        return lesson_command(a, store, life)
    if a.command=='session-review-ack':
        from .session_knowledge import acknowledge_review
        return acknowledge_review(store,session_input(a))
    if a.command=='primary-check':
        from .primary_remote import check
        return check(store,session_input(a))
    if a.command=='prime-context':
        from .read_snapshot import prime
        return {'ok':True,'state':'READY' if prime(store) else 'UNAVAILABLE'}
    if a.command=='auto-update':
        from .manual_knowledge import automatic
        return automatic(store,session_input(a))
    if a.command in ('manual-init','manual-update'):
        from .manual_knowledge import run
        return run(store,initialize=a.command=='manual-init',force_repack=a.force_repack)
    if a.command=='upgrade-preview':return life.upgrade_preview(store)
    if a.command=='upgrade-apply':return life.upgrade(store,a.approve)
    if a.command=='review':return life.dispose(store,a.id,a.disposition,a.reason)
    if a.command=='history':return life.history(store,a.id)
    if a.command=='scan-status':return discovery.status(store,a.scan_id)
    if a.command=='reconcile':return discovery.reconcile(store,a.scan_id)
    if a.automatic:
        return automatic_scan(a, store, discovery)
    if a.command=='scan':return discovery.scan(store,a.scan_id,a.max_files,a.base,a.head,a.restart,a.incremental,a.retry_blocked)
    if a.command=='version':
        return {'ok':True,'version':__version__,'candidate_version':2,'store_format':'knowledge-sqlite-v1','operations':['add','update','retire','supersede','reactivate'],'discovery':True}
    if a.command=='submit':
        if not a.input:
            raise KnowledgeError('input-required')
        return store.submit(loads(read_text(a.input)))
    if a.command=='apply':
        return store.apply(a.plan,a.approve)
    if a.command=='acknowledge':
        return store.acknowledge(a.plan)
    if a.command=='context':
        return store.context(a.task,a.max_bytes,a.max_items,a.include_unconfirmed)
    if a.command=='lookup':
        return store.lookup(a.kind,a.id)
    if a.command.startswith('migrate-') or a.command=='restore-legacy':
        return migration_command(a)
    commands = {'init': store.init, 'validate': store.validate, 'prepare': store.prepare,
                'status': store.status, 'recover': store.recover, 'export': store.export}
    return commands[a.command]()


EARLY_ROUTES = {
    'confluence-source-status': confluence_source_status,
    'confluence-collect': confluence_collect,
    'status-summary': status_summary,
    'session-context': session_request,
    'session-rules': session_request,
    'session-review-sources': session_request,
}

COMMAND_ROUTES = {
    'memory-inspect': memory_command,
    'memory-history': memory_command,
    'memory-retire': memory_command,
    'memory-learn': memory_command,
    'memory-teach': memory_command,
    'memory-lookup': memory_command,
    'runtime-import': runtime_import,
    'overlay': knowledge_read,
    'dictionary': knowledge_read,
    'architecture': knowledge_read,
    'runtime-knowledge': knowledge_read,
    'gaps': knowledge_read,
    'evaluate': knowledge_read,
    'engineering-manage': engineering_command,
    'engineering-archive': engineering_command,
    'test-results': engineering_command,
    'impact': engineering_command,
    'test-knowledge': engineering_command,
    'traceability': engineering_command,
    'decisions': engineering_command,
    'semantic-navigation': semantic_navigation,
    'semantic-index': semantic_command,
    'semantic-symbols': semantic_command,
}

READ_ONLY_COMMANDS = frozenset(('version', 'validate', 'context', 'lookup', 'status', 'export', 'reconcile', 'history', 'scan-status', 'memory-lookup', 'memory-inspect', 'memory-history', 'semantic-symbols', 'impact', 'test-knowledge', 'traceability', 'decisions', 'overlay', 'dictionary', 'architecture', 'runtime-knowledge', 'gaps', 'evaluate'))

def execute(a):
    if (a.total_files is not None or a.scan_budget_ms is not None or a.remote_interval_ms) and not (a.command=='scan' and a.automatic):
        raise KnowledgeError('automatic-scan-controls-conflict')
    if a.cursor is not None and a.command!='gaps':
        raise KnowledgeError('cursor-requires-gaps')
    if a.force_repack and a.command!='manual-update':
        raise KnowledgeError('force-repack-requires-manual-update')
    if a.semantic_request and a.command!='semantic-index':
        raise KnowledgeError('semantic-request-controls-conflict')
    if a.native_review and a.command!='memory-learn':
        raise KnowledgeError('native-review-controls-conflict')
    early = EARLY_ROUTES.get(a.command)
    if early is not None:
        return early(a)
    if a.command not in READ_ONLY_COMMANDS:
        from .access import require_maintainer
        require_maintainer()
    return COMMAND_ROUTES.get(a.command, store_command)(a)




def main():
    args=parser().parse_args()
    from .learning_worker import dispatch
    result=dispatch(args,execute)
    if args.command == 'impact' and 256 <= args.max_bytes <= 1000000:
        result = fit_read_response(result, args.max_bytes)
    emit_json(result)
    return 0 if result['ok'] else 1


if __name__=='__main__':
    sys.exit(main())
