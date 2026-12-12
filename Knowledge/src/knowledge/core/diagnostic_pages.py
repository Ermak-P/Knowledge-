"""Bounded diagnostic projections, never a truncated approval payload."""
from .util import canonical_json, require


def compact(value,depth=0):
    if isinstance(value,str):return value if len(value)<=240 else value[:240]+'…'
    if isinstance(value,list):return {'items':[compact(v,depth+1) for v in value[:4]],'total':len(value),'truncated':True} if len(value)>4 else [compact(v,depth+1) for v in value]
    if isinstance(value,dict):
        if depth>5:return {'truncated':True,'detail':'nested projection depth exceeded'}
        result={k:compact(v,depth+1) for k,v in list(value.items())[:24]}
        if len(value)>24:result['_truncated_keys']=len(value)-24
        return result
    return value


def page(rows,header,cursor,limit,budget):
    require(type(budget) is int and 256<=budget<=1000000,'invalid-byte-budget')
    answer={**header,'rows':[],'total':len(rows),'next_cursor':None,'diagnostic_projection':True,'truncated':False}
    for index in range(cursor,min(len(rows),cursor+limit)):
        raw=rows[index];value=compact(raw)
        if value!=raw:
            answer['truncated']=True
            if isinstance(value,dict):value={**value,'detail_reference':{'cursor':index}}
        candidate={**answer,'rows':answer['rows']+[value],'next_cursor':index+1 if index+1<len(rows) else None}
        if len(canonical_json(candidate).encode())>budget:
            if answer['rows']:break
            value={'detail_reference':{'cursor':index},'truncated':True}
            candidate={**answer,'rows':[value],'truncated':True,'next_cursor':index+1 if index+1<len(rows) else None}
            if len(canonical_json(candidate).encode())>budget:return {'ok':False,'error':'diagnostic-budget-too-small','cursor':cursor,'minimum_budget':1024}
        answer=candidate
    return answer


def diagnostics(runtime,directory,scope='full',section='failures',cursor=0,limit=20,max_bytes=16000,group=None,candidate=None,operation=None,plan=None,collection=None,scan_id=None):
    from .diagnostic_contract import validate
    from .project_commands import runtime_at, resolve_root, last_incremental, no_scan, scan_binding
    from . import discovery, scan_jobs
    from .auto_init import read_json
    from .project import safe_path
    from .store import Store
    validate(scope, section, cursor, limit, max_bytes, group=group, candidate=candidate,
             operation=operation, plan=plan, collection=collection, scan_id=scan_id)
    runtime=runtime_at(runtime);root=resolve_root(directory);store=Store(root);project=store.project
    require(not root.is_relative_to(runtime) and not runtime.is_relative_to(root),'runtime-and-project-must-be-separate')
    if section == 'candidates':
        if scan_id is not None:
            scans = discovery.status(store, scan_id)['scans']
            require(len(scans) == 1, 'unknown-scan', {'next_invocation': {'section': 'scans'}})
            require(bool(scans[0].get('incremental')) == (scope == 'incremental'), 'scan-job-scope-binding-mismatch')
            rows = [{'candidate': cid} for cid in scans[0]['candidates']]
        elif plan is not None:
            rows = store.plan_dispositions(plan)
        else:
            with store._telemetry_connection({'queue'}) as db:
                rows = [{'candidate': cid, 'status': status} for cid, status in
                        db.execute('SELECT id,status FROM queue ORDER BY id')]
        return page(rows, {'ok': True, 'section': section, 'scan_id': scan_id, 'plan': plan}, cursor, limit, max_bytes)
    if section in ('plan-progress', 'plan-dispositions'):
        from . import plan_jobs
        base = safe_path(runtime / 'state/projects' / project.identity)
        job = plan_jobs.summary(plan_jobs.read_state(base / 'plan', project.describe()))
        if section == 'plan-progress':
            path = safe_path(base / 'plan-progress.json')
            progress = job.get('progress')
            if progress:
                progress = {**progress, 'job_id': job['job_id'], 'worker_state': job['worker_state']}
            elif path.exists():
                progress = read_json(path, max_bytes=65536)
            return page([progress] if progress else [], {'ok':True, 'section':section}, cursor, limit, max_bytes)
        pid = plan or job.get('canonical_plan')
        require(pid is not None, 'plan-dispositions-require-prepared-plan')
        return page(store.plan_dispositions(pid), {'ok':True, 'section':section, 'plan':pid},
                    cursor, limit, max_bytes)
    if section=='candidate':
        import hashlib
        require(type(max_bytes) is int and 256<=max_bytes<=1000000,'invalid-byte-budget')
        if max_bytes<1024:return {'ok':False,'error':'diagnostic-budget-too-small','minimum_budget':1024}
        text=store.candidate_text(candidate,operation,plan);require(cursor<=len(text),'invalid-diagnostic-offset')
        end=min(len(text),cursor+max(1,min(2048,(max_bytes-768)//8)))
        result={'ok':True,'section':section,'candidate':candidate,'operation':operation,'plan':plan,'cursor':cursor,
                'next_cursor':end if end<len(text) else None,'total_chars':len(text),'text':text[cursor:end],
                'record_hash':hashlib.sha256(text.encode()).hexdigest(),'canonical_unchanged':True}
        require(len(canonical_json(result).encode())<=max_bytes,'diagnostic-budget-too-small');return result
    if section=='duplicates':
        counts,rows=store.duplicate_diagnostics(group)
        return page(rows,{'ok':True,'section':section,'counts':counts,'group':group,'canonical_unchanged':True},cursor,limit,max_bytes)
    if section=='scans':
        scans=discovery.status(store,scan_id,summaries=True)['scans']
        rows=[{'scan_id':s['id'],'source_identity':s['snapshot']['identity'],'revision':s['snapshot']['revision'],
               'complete':s['complete'],'state':s.get('state'),'coverage':s.get('counters'),'incremental':s.get('incremental',False),
               **({'recovery_of': s['recovery_of']} if s.get('recovery_of') else {})} for s in scans]
        return page(rows,{'ok':True,'section':section,'canonical_unchanged':True},cursor,limit,max_bytes)
    base=safe_path(runtime / 'state/projects' / project.identity)
    job = None
    compatibility = None
    if scan_id is None:
        folder = base / 'full' if scope == 'full' else last_incremental(base)
        if folder is None or not safe_path(folder / 'job.json').exists():
            return no_scan(root)
        binding, _ = scan_binding(runtime, project)
        job = scan_jobs.status(folder, binding['root'])
        compatibility = scan_jobs.compatibility(job, binding)
        scan_id = job.get('scan_id')
    if section == 'checkpoint':
        rows = [{'scan_id': scan_id, 'job_id': job['job'], 'worker_state': job['state'],
                 'scope': job['scope'], **compatibility}]
        return page(rows, {'ok':True,'section':section,'canonical_unchanged':True}, cursor, limit, max_bytes)
    require(scan_id, 'scan-checkpoint-not-yet-available', compatibility)
    scans=discovery.status(store,scan_id)['scans']
    require(len(scans)==1,'unknown-scan')
    state=scans[0]
    require(bool(state.get('incremental')) == (scope == 'incremental'), 'scan-job-scope-binding-mismatch')
    if section in ('failures','coverage'):
        rows=[{'path':path,**{k:v for k,v in entry.items() if k not in ('working_blob','git_blob','head_blob')}}
              for path,entry in sorted(state['coverage'].items())
              if section=='coverage' or entry['status'] in ('blocked','excluded') or entry.get('processing_status')=='partial']
        if section=='failures':rows.extend(state['snapshot']['exclusions']);rows.extend(state['snapshot'].get('coverage_errors',[]))
    elif section=='policy':rows=[state['snapshot']['policy']]
    elif section=='impact':
        impact=state.get('impact',{});require(collection is None or collection in impact,'unknown-impact-collection')
        rows=[{'category':kind,'value':item} for kind,items in sorted(impact.items()) if collection is None or kind==collection for item in (items if isinstance(items,list) else [items])]
    elif section=='identity':
        identity=state.get('identity_verification') or {}
        rows=[{'path':path,'reason':'missing-compatible-cached-analysis'} for path in identity.get('missing_files',[])]+[{'id':identifier,'reason':'ambiguous-identity'} for identifier in identity.get('ambiguous_ids',[])]
    else:
        review=discovery.reconcile(store,state['id']);rows=review['claims']+review['negative_evidence_gaps']
    return page(rows,{'ok':True,'section':section,'scan_id':state['id'],'state':job['state'] if job else state.get('state'),'coverage':state.get('counters'),
            **({'impact_summary':{k:len(v) for k,v in state.get('impact',{}).items() if isinstance(v,list)},'collection':collection} if section=='impact' else {}),
            **({'binding_matches_current':compatibility['configuration'] == 'unchanged', 'compatibility':compatibility} if job else {}),
            'canonical_unchanged':True},cursor,limit,max_bytes)
