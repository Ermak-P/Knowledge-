"""One explicit project initialization, using existing durable refresh jobs.

No new tables or long-running HTTP requests: the client observes the exact
project-scoped job until both source inventory and configured semantics exist.
"""
import secrets
from knowledge.shared.util import digest, loads, require, KnowledgeError
from .domain import bounded_text
from .discovery import unchanged, source_ref


def configured_sources(configs):
    require(isinstance(configs,dict) and len(configs)<=1000,'invalid-source-configuration')
    for project,config in configs.items():
        bounded_text(project)
        require(isinstance(config,dict) and {'root','ref'}<=set(config)<={'root','ref','semantic','bootstrap'},'invalid-source-configuration')
        require(isinstance(config['root'],str) and isinstance(config['ref'],str),'invalid-source-configuration')
        if 'semantic' in config:
            require(isinstance(config['semantic'],dict),'invalid-semantic-configuration')
        if 'bootstrap' in config:
            boot=config['bootstrap']
            require(isinstance(boot,dict) and set(boot)=={'organization','principal'},'invalid-bootstrap-configuration')
            bounded_text(boot['organization']);bounded_text(boot['principal'])
    return configs


def source_config(config):
    return {k:config[k] for k in ('root','ref')}


def start(db,token,project,configs,*,bootstrap=False,member_token=None):
    if bootstrap:
        config=configs.get(project)
        require(config is not None,'project-source-not-configured')
        settings=config.get('bootstrap')
        require(settings is not None,'project-bootstrap-not-configured')
        bounded_text(member_token,256)
        require(len(member_token)>=32 and member_token!=token,'invalid-bootstrap-member-token')
        # Validate trusted checkout before making any persistent changes.
        try:source_ref(source_config(config))
        except OSError as exc:raise KnowledgeError('project-checkout-unavailable') from exc
        db.initialize()
        db.enroll(settings['organization'],project,settings['principal'],member_token)
        token=member_token
    return advance(db,token,project,configs)


def status(db,token,project,configs,request):
    require(isinstance(request,dict) and set(request)=={'stage','job'},'invalid-initialization-status')
    require(request['stage'] in ('source','semantic'),'invalid-initialization-stage')
    job=bounded_text(request['job'],64)
    require(len(job)==64 and all(ch in '0123456789abcdef' for ch in job),'invalid-initialization-job')
    return advance(db,token,project,configs,previous=(request['stage'],job))


def _job(db,c,pid,actor,stage):
    kind='refresh-'+stage
    # All enqueues serialize by project/kind. The project read fence prevents
    # a worker from claiming a pending job between these two operations.
    db.entity_lock(c,'kn-job:'+digest([pid,kind]))
    row=c.execute("""SELECT TOP (1) id,state,attempts,last_error FROM kn.jobs
        WHERE project_id=? AND kind=? AND state IN ('pending','running')
        ORDER BY CASE WHEN state='running' THEN 0 ELSE 1 END,available_at,id""",pid,kind).fetchone()
    if row:
        return {'ok':True,'state':row[1],'stage':stage,'job':row[0],'attempts':row[2],'last_error':row[3]}
    queued=db.enqueue(c,pid,actor,{'kind':kind,'key':'init-'+secrets.token_hex(16)})
    return {'ok':True,'state':queued['state'],'stage':stage,'job':queued['id'],'attempts':0}


def _receipt(c,pid,stage,job):
    row=c.execute('SELECT state,attempts,last_error,result FROM kn.jobs WHERE project_id=? AND id=? AND kind=?',
                  pid,job,'refresh-'+stage).fetchone()
    if row:return row
    row=c.execute('SELECT attempts,result FROM kn.job_receipts WHERE project_id=? AND id=? AND kind=?',pid,job,'refresh-'+stage).fetchone()
    if row:return ('done',row[0],None,row[1])
    require(False,'initialization-job-not-found')


def advance(db,token,project,configs,previous=None):
    if not db._schema_ready:db.check_schema()
    with db.transaction() as c:
        pid,_,_,actor=db.authorize(c,token,project,'contributor',False)
        config=configs.get(project)
        require(config is not None,'project-source-not-configured')
        completed=None
        if previous:
            stage,job=previous
            state,attempts,error,raw_result=_receipt(c,pid,stage,job)
            if state!='done':
                result={'ok':True,'state':'failed' if state=='dead' else state,'stage':stage,'job':job,'attempts':attempts,'last_error':error}
                if stage=='source' and state in ('pending','running'):
                    result['processed_files']=c.execute('SELECT COUNT_BIG(*) FROM kn.source_checkpoints WHERE project_id=? AND job_id=?',pid,job).fetchone()[0]
                return result
            if stage=='semantic' and raw_result:completed=loads(raw_result)
        row=c.execute('SELECT metadata FROM kn.source_snapshots WHERE project_id=?',pid).fetchone()
        snapshot=loads(row[0]) if row else None
        if not unchanged(source_config(config),snapshot):
            return _job(db,c,pid,actor,'source')
        files=snapshot['file_count']
        require(files>0,'initialization-source-empty')
        require(c.execute('SELECT COUNT_BIG(*) FROM kn.source_files WHERE project_id=?',pid).fetchone()[0]==files,'initialization-source-index-incomplete')
        settings=config.get('semantic')
        # .NET workspaces must not silently report ready without Roslyn.
        if settings is None:
            dotnet=c.execute("SELECT TOP (1) 1 FROM kn.source_files WHERE project_id=? AND LOWER(path) LIKE '%.csproj'",pid).fetchone()
            require(not dotnet,'semantic-not-configured')
            semantic={'state':'not-applicable'}
        else:
            from .semantic import candidates
            from .semantic_storage import read_graph
            target=settings.get('target','net10.0');configuration=settings.get('configuration','Debug')
            solution=settings.get('solution');evaluated=settings.get('evaluated',False)
            matches=[]
            for scope,raw,hashed in candidates(c,pid,snapshot,target,configuration,solution):
                # The public metadata is integrity checked before ready.
                meta,_=read_graph(c,pid,scope,raw,hashed)
                if meta['evaluated']==evaluated:matches.append((scope,meta))
            require(len(matches)<=1,'initialization-semantic-solution-ambiguous')
            if not matches:
                # A finished job can target a previously configured solution,
                # framework or Git identity (including after a service restart).
                # Requeue only if its completed input differs. A job that claims
                # success for the requested scope but has no graph is an error.
                if completed:
                    scope=completed.get('semantic') or {}
                    same_input=(completed.get('source_identity')==snapshot['identity']
                                and scope.get('target')==target and scope.get('configuration')==configuration
                                and scope.get('evaluated')==evaluated and (not solution or scope.get('solution')==solution))
                    require(not same_input,'initialization-semantic-index-incomplete')
                elif previous and previous[0]=='semantic':
                    require(False,'initialization-semantic-index-incomplete')
                return _job(db,c,pid,actor,'semantic')
            scope,meta=matches[0]
            symbols=c.execute('SELECT COUNT_BIG(*) FROM kn.semantic_nodes WHERE project_id=? AND scope=?',pid,scope).fetchone()[0]
            relationships=c.execute('SELECT COUNT_BIG(*) FROM kn.semantic_edges WHERE project_id=? AND scope=?',pid,scope).fetchone()[0]
            require(symbols>0,'initialization-semantic-empty')
            semantic={'state':'indexed','complete':meta['complete'],'gaps':meta['gap_count'],
                      'symbols':symbols,'relationships':relationships,'solution':meta['solution'],
                      'configuration':configuration,'target':target}
        return {'ok':True,'schema':db.SCHEMA_VERSION,'state':'ready','revision':snapshot['revision'],
                'files':files,'observations':c.execute('SELECT COUNT_BIG(*) FROM kn.source_observations WHERE project_id=?',pid).fetchone()[0],
                'semantic':semantic,'claims':c.execute("SELECT COUNT_BIG(*) FROM kn.records WHERE project_id=? AND kind='claims'",pid).fetchone()[0]}
