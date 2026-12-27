"""Revision-aware knowledge operations and historical store migration."""
from contextlib import closing
from copy import deepcopy
from datetime import datetime, timezone
import sqlite3
from .util import require, canonical_json, loads, fingerprint
from .sqlite_snapshot import Connection, view


def now():
    return datetime.now(timezone.utc).isoformat()


def enabled(db):
    return db.execute("SELECT value FROM metadata WHERE key='p1'").fetchone() == ('1',)


def envelope(value):
    from .record_schema import shape, empty
    require(isinstance(value,dict) and set(value)=={'version','operation','operations','reason','source'}, 'invalid-candidate-envelope')
    require(type(value['version']) is int and value['version']==2 and value['operation']=='batch','unsupported-operation')
    require(isinstance(value['reason'],str) and bool(value['reason'].strip()),'reason-required')
    require(value['source'] is None or isinstance(value['source'],dict),'invalid-source-binding')
    if value['source'] is not None:
        import re
        source=value['source']
        from .confluence import is_binding,binding_shape
        if is_binding(source):binding_shape(source)
        else:require(set(source) in ({'identity','revision','kind'},{'identity','revision','kind','delta'}) and isinstance(source['identity'],str) and re.fullmatch('[a-f0-9]{64}',source['identity']) and (source['revision'] is None or isinstance(source['revision'],str)) and source['kind'] in ('committed','working-tree-with-hashes','filesystem-no-history','primary-commit'),'invalid-source-binding',{'expected_kinds':['committed','working-tree-with-hashes','filesystem-no-history','primary-commit','confluence']})
    require(isinstance(value['operations'],list) and 0<len(value['operations'])<=10000,'invalid-operations')
    value=deepcopy(value)
    seen=set()
    records=empty()
    for op in value['operations']:
        require(isinstance(op,dict) and set(op)=={'action','kind','id','expected','payload','successor'},'invalid-operation-fields')
        require(op['action'] in ('add','update','retire','supersede','reactivate') and op['kind'] in ('claims','evidence','relationships'),'unsupported-operation')
        require(isinstance(op['id'],str) and op['id'] not in seen,'ambiguous-operation-target');seen.add(op['id'])
        require(type(op['expected']) is int and op['expected']>=0,'invalid-expected-revision')
        if op['action']=='reactivate':require(op['kind'] in ('claims','relationships'),'unsupported-reactivation-kind')
        if op['action'] in ('add','update','reactivate'):
            require(op['successor'] is None and isinstance(op['payload'],dict) and op['payload'].get('id')==op['id'],'invalid-operation-payload')
            field='evidence' if op['kind']=='claims' else 'substantiates' if op['kind']=='evidence' else None
            if field and isinstance(op['payload'].get(field),list) and all(isinstance(i,str) for i in op['payload'][field]):
                op['payload'][field]=list(dict.fromkeys(op['payload'][field]))
            records[op['kind']].append(op['payload'])
        else:
            require(op['payload'] is None,'unexpected-operation-payload')
            require(op['kind'] in ('claims','relationships'),'unsupported-retirement-kind')
            require((op['action']=='supersede' and op['kind']=='claims' and isinstance(op['successor'],str) and op['successor']!=op['id']) or
                    (op['action']=='retire' and op['successor'] is None),'invalid-successor')
    shape(records)
    require(all(c['evidence'] for c in records['claims']),'candidate-requires-evidence')
    from .confluence import is_binding
    require(is_binding(value['source']) or not any(is_binding(e.get('source')) for e in records['evidence']),
            'confluence-requires-native-source-binding')
    return value


def op(action,kind,identifier,expected,payload=None,successor=None):
    return dict(action=action,kind=kind,id=identifier,expected=expected,payload=payload,successor=successor)


def batch(operations,reason,source=None):
    return envelope(dict(version=2,operation='batch',operations=operations,reason=reason,source=source))


def latest(db, *, copy=True):
    states=view(db,'latest-revisions',lambda:{i:loads(p) for i,p in db.execute('SELECT id,payload FROM revisions r WHERE revision=(SELECT MAX(revision) FROM revisions WHERE id=r.id)')})
    return deepcopy(states) if copy else states


def revision(db,identifier):
    return db.execute('SELECT COALESCE(MAX(revision),0) FROM revisions WHERE id=?',(identifier,)).fetchone()[0]


def append(db,identifier,kind,payload,state,pid,reason,source,successor=None):
    value=dict(id=identifier,kind=kind,revision=revision(db,identifier)+1,record=payload,lifecycle=state,
               successor=successor,plan=pid,reason=reason,source=source,captured_at=now(),verified_at=None)
    db.execute('INSERT INTO revisions VALUES (?,?,?)',(identifier,value['revision'],canonical_json(value)))
    return value


def state_fingerprint(store,db):
    return fingerprint({'records':store._records(db),'revisions':latest(db)})


def simulate(store,db,items,check_source=True,*,records=None,revisions=None):
    records=store._records(db) if records is None else records
    current={r['id']:(g,r) for g,rs in records.items() for r in rs}
    states=latest(db) if revisions is None else dict(revisions)
    versions={i:s['revision'] for i,s in states.items()};touched=set()
    if check_source:verify_source_bindings(store,items.values(),db)
    for value in items.values():
        for change in value['operations']:
            i=change['id']; require(i not in touched,'conflicting-batch-target');touched.add(i)
            require(versions.get(i,0)==change['expected'],'stale-expected-revision',i)
            action=change['action']; prior=current.get(i)
            if action=='add': require(prior is None and change['expected']==0,'record-id-conflict')
            else:
                require(prior is not None and prior[0]==change['kind'],'unknown-operation-target')
                require(states[i]['lifecycle']==('retired' if action=='reactivate' else 'active'),'invalid-reactivation-target' if action=='reactivate' else 'inactive-target')
            payload,lifecycle,successor=resulting_record(change,prior[1] if prior else None)
            current[i]=(change['kind'],payload)
            states[i]={'lifecycle':lifecycle,'successor':successor}
    combined={g:[] for g in records}
    for kind,r in current.values():combined[kind].append(r)
    validate_model(combined,states)
    return combined


def apply_item(store,db,value,pid):
    from .store import checkpoint
    for change in value['operations']:
        i=change['id']; prior=db.execute('SELECT payload FROM records WHERE id=?',(i,)).fetchone()
        payload,state,successor=resulting_record(change,loads(prior[0]) if prior else None)
        if change['action']=='add':db.execute('INSERT INTO records VALUES (?,?,?)',(i,change['kind'],canonical_json(payload)))
        elif change['action'] in ('update','reactivate'):db.execute('UPDATE records SET payload=? WHERE id=?',(canonical_json(payload),i))
        append(db,i,change['kind'],payload,state,pid,value['reason'],value['source'],successor)
        checkpoint('canonical-record-written')


def upgrade_snapshot(db):
    return {table:list(db.execute('SELECT * FROM '+table+' ORDER BY rowid')) for table in ('metadata','records','queue','plans','history')}


def initialize_revisions(db):
    db.execute('CREATE TABLE revisions(id TEXT, revision INTEGER, payload TEXT NOT NULL, PRIMARY KEY(id,revision))')
    db.execute('CREATE TABLE scans(id TEXT PRIMARY KEY,payload TEXT NOT NULL)')
    db.execute('CREATE TABLE reviews(sequence INTEGER PRIMARY KEY,payload TEXT NOT NULL)')
    from .record_schema import empty
    records=empty()
    for identifier,kind,payload in db.execute('SELECT id,kind,payload FROM records'):
        record=loads(payload)
        records[kind].append(record)
        append(db,identifier,kind,record,'active','upgrade','preserved historical payload; verification time unknown',None)
    validate_model(records,latest(db))
    # Seal old ownership to historical receipts without altering historical queue/plans/history.
    db.execute('CREATE TABLE receipts(plan TEXT PRIMARY KEY,payload TEXT NOT NULL)')
    for pid,p,state in db.execute("SELECT id,payload,status FROM plans WHERE status!='PREPARED'"):
        db.execute('INSERT INTO receipts VALUES (?,?)',(pid,p))
    db.execute("INSERT INTO metadata VALUES ('p1','1')")


def upgrade_preview(store):
    with store.connection() as db:
        version=db.execute("SELECT value FROM metadata WHERE key='p1'").fetchone()
        require(version is None or version==('1',),'unsupported-extension-version')
        value={'version':1,'operation':'upgrade-p1','project':store.project.identity,'base':fingerprint(upgrade_snapshot(db)),'already_upgraded':version is not None}
        return {'ok':True,'fingerprint':fingerprint(value),**value}


def upgrade(store,approval):
    from .access import require_maintainer
    require_maintainer()
    preview=upgrade_preview(store);require(approval==preview['fingerprint'],'exact-upgrade-approval-required')
    if preview['already_upgraded']:return {'ok':True,'result':'already-upgraded'}
    # A SQLite-consistent backup is retained before mutation; never overwrite one.
    backup=store.base/('backup-'+preview['fingerprint'][7:]+'.sqlite3')
    if not backup.exists():
        with closing(sqlite3.connect(store.path)) as source,closing(sqlite3.connect(backup)) as dest, dest:source.backup(dest)
    with closing(sqlite3.connect(backup,factory=Connection)) as saved:
        require(fingerprint(upgrade_snapshot(saved))==preview['base'],'backup-state-mismatch-repreview')
    with store.connection(True) as db:
        require(fingerprint(upgrade_snapshot(db))==preview['base'],'stale-upgrade-preview')
        require(not enabled(db),'upgrade-already-completed-repreview')
        store._records(db)
        initialize_revisions(db)
    return {'ok':True,'result':'upgraded','backup':str(backup)}


def dispose(store,cid,disposition,reason):
    require(disposition in ('pending','rejected','deferred') and isinstance(reason,str) and reason.strip(),'invalid-review-disposition')
    with store.connection(True) as db:
        require(enabled(db),'upgrade-required')
        row=db.execute('SELECT payload,status FROM queue WHERE id=?',(cid,)).fetchone()
        require(row is not None and row[1]!='imported','candidate-not-reviewable')
        # A committed pending acknowledgment must retain ownership.
        for payload, in db.execute("SELECT payload FROM plans WHERE status='COMMITTED'"):
            require(cid not in loads(payload)['included'],'acknowledge-before-review')
        db.execute('INSERT INTO reviews(payload) VALUES (?)',(canonical_json(dict(candidate=cid,payload=loads(row[0]),disposition=disposition,reason=reason,at=now())),))
        db.execute('UPDATE queue SET status=? WHERE id=?',(disposition,cid))
    return {'ok':True,'candidate':cid,'disposition':disposition}


def history(store,identifier):
    with store.canonical_connection() as db:
        require(enabled(db),'upgrade-required')
        return {'ok':True,'id':identifier,'revisions':[loads(p) for p, in db.execute('SELECT payload FROM revisions WHERE id=? ORDER BY revision',(identifier,))]}


def active(store,db,records,diagnostics=False,*,identifiers=None,verified_scope=None):
    require(enabled(db),'upgrade-required')
    states=latest(db, copy=False)
    from .discovery_freshness import freshness,analysis_scope,identity_scope,DISCOVERY_METHODS
    evidence={e['id']:e for e in records['evidence']}
    selected=[c for c in records['claims'] if identifiers is None or c['id'] in identifiers]
    needs_scope=any(evidence[i].get('provenance',{}).get('method') in DISCOVERY_METHODS
        for c in selected if states[c['id']]['lifecycle']=='active' for i in c['evidence'] if i in evidence)
    scope=verified_scope if verified_scope is not None else identity_scope(analysis_scope(store.project.root,db=db),records) if needs_scope else None
    evidence_checks={};source_cache={}
    checks={c['id']:freshness(store.project.root,c,records,scope,db=db,evidence=evidence,evidence_checks=evidence_checks,source_cache=source_cache) for c in selected if states[c['id']]['lifecycle']=='active'}
    allowed={i for i,check in checks.items() if check['trusted']}
    dependents={}
    for claim in selected:
        if claim['id'] in allowed:
            for dependency in claim['depends_on']:
                dependents.setdefault(dependency,[]).append(claim['id'])
    pending=[dependency for dependency in dependents if dependency not in allowed]
    while pending:
        for identifier in dependents.get(pending.pop(),()):
            if identifier in allowed:
                allowed.remove(identifier)
                pending.append(identifier)
    from .trust import effective_claim
    result=dict(claims=[dict(effective_claim(c,evidence),_revision_state={'lifecycle':'active','revision':states[c['id']]['revision'],'freshness':checks[c['id']]}) for c in selected if c['id'] in allowed],
        evidence=records['evidence'],relationships=[r for r in records['relationships'] if states[r['id']]['lifecycle']=='active' and r['from'] in allowed and r['to'] in allowed])
    if diagnostics:
        result['_excluded']=[]
        for c in selected:
            if c['id'] in allowed:continue
            state=states[c['id']];check=checks.get(c['id'])
            reason='lifecycle-'+state['lifecycle'] if state['lifecycle']!='active' else 'dependency-filtered' if check and check['trusted'] else 'evidence-filtered'
            if check and 'not-analyzed' in check.get('evidence',{}).values():reason='blocked-source-scope'
            result['_excluded'].append({'claim':c,'revision':state['revision'],'lifecycle':state['lifecycle'],'reason':reason,'freshness':check})
    return result


def validate_model(records,states):
    """Validate full references and the current graph separately from historical edges."""
    from .record_schema import shape
    shape(records)
    claims={r['id']:r for r in records['claims']};evidence={r['id']:r for r in records['evidence']}
    require(set(states)=={r['id'] for rs in records.values() for r in rs},'revision-identity-mismatch')
    active={i for i,s in states.items() if s['lifecycle']=='active'}
    # Exact statements: case, whitespace and quoted values carry meaning.
    statements=[c['statement'] for i,c in claims.items() if i in active]
    require(len(statements)==len(set(statements)),'duplicate-statement')
    validate_successors(states,set(claims))
    from .validation import validate_graph
    validate_graph({'claim': claims, 'evidence': evidence,
                    'relationship': {r['id']: r for r in records['relationships']}}, active=active)
    return []


def verify_source_bindings(store,values,db=None,git_identity=None):
    from .confluence import is_binding,validate_candidate
    from .util import digest
    values=list(values)
    primary={digest(v):v for v in values if (v.get('source') or {}).get('kind')=='primary-commit'}
    if db is None and (primary or any(is_binding(v.get('source')) for v in values)):
        with store.connection() as connection:return verify_source_bindings(store,values,connection,git_identity)
    for value in values:
        if db is not None:validate_candidate(db,value)
    if primary:
        from .discovery import current_primary_candidates
        require(current_primary_candidates(store,db,primary)==set(primary),'source-drift-before-commit-rescan-required')
    identities={v['source']['identity'] for v in values if v.get('source') is not None and not is_binding(v['source']) and v['source']['kind']!='primary-commit'}
    if identities:
        from .discovery_source import inventory
        current=git_identity if git_identity is not None else inventory(store.project.root)['identity']
        require(identities=={current},'source-drift-before-commit-rescan-required')


def validate_successors(states,claims):
    for identifier,state in states.items():
        if state['lifecycle']!='superseded':continue
        seen={identifier};target=state['successor']
        while True:
            require(target in claims,'successor-must-be-claim')
            require(target not in seen,'successor-cycle')
            seen.add(target);successor=states[target]
            if successor['lifecycle']=='active':break
            require(successor['lifecycle']=='superseded','inactive-successor-terminal')
            target=successor['successor']


def resulting_record(change,previous):
    """One transition definition for preview and commit; target checks stay upstream."""
    action=change['action']
    states={'add':'active','update':'active','reactivate':'active','retire':'retired','supersede':'superseded'}
    require(action in states,'unsupported-operation')
    payload=change['payload'] if action in ('add','update','reactivate') else previous
    require(payload is not None,'unknown-operation-target')
    return deepcopy(payload),states[action],change['successor']
