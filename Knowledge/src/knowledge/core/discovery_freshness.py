"""Current evidence and reusable identity scope for trusted knowledge reads."""
from pathlib import Path
from .util import KnowledgeError
from .project import safe_path
from .runtime_paths import DIRECTORY as RUNTIME_DIR
from . import source_reader, discovery_source
from .discovery_source import VERSION, LIMIT
from . import discovery_cache as file_cache

LEGACY_METHODS={'dotnet-lexical-v1','dotnet-lexical-v2'}
DISCOVERY_METHODS=LEGACY_METHODS|{VERSION}
CURRENT_EVIDENCE=('unchanged','anchor-valid-file-changed','current-registered-confluence-snapshot','unchanged-content-newer-confluence-version')


def fresh_evidence(root,e,scope=None,db=None,*,source_cache=None):
    from .confluence import is_binding,evidence_freshness
    if is_binding(e.get('source')):
        if db is not None:return evidence_freshness(None,e,db)
        from .store import Store
        return evidence_freshness(Store(root),e)
    path=e.get('source'); path=path.get('reference') if isinstance(path,dict) else path
    location=e.get('location','');location=location.get('reference','') if isinstance(location,dict) else location
    if not e.get('content_hash') or not isinstance(path,str):return 'not-verifiable'
    p=Path(path)
    if p.is_absolute() or '..' in p.parts:return 'not-verifiable'
    relative = p.as_posix()
    method=e.get('provenance',{}).get('method')
    if any(part.casefold() == RUNTIME_DIR for part in p.parts):
        if method == 'update-by-cr-v1':
            from .cr_workflow import artifact_freshness
            try:
                return artifact_freshness(root, e, db)
            except (OSError, UnicodeError, KnowledgeError):
                return 'not-verifiable'
        return 'not-verifiable'
    try:
        if method in DISCOVERY_METHODS and method not in LEGACY_METHODS and scope is None:
            scope = analysis_scope(root,db=db)
        reads = scope.get('_evidence_sources') if scope is not None else source_cache
        wanted = scope.get('_evidence_anchors', {}).get(relative, ()) if scope is not None and reads is not None else ()
        reusable = reads is not None and (method not in DISCOVERY_METHODS or e['description'] in wanted)
        if reusable and relative in reads:
            source = reads[relative]
        else:
            source = _evidence_source(root, relative, scope, wanted if reusable else (e['description'],))
            if reusable:
                reads[relative] = source
        if isinstance(source, str):
            return source
        entry, anchors = source
        if method in DISCOVERY_METHODS:
            if method in LEGACY_METHODS:return 'legacy-identity-review-required'
            aliases=scope.get('identity_aliases',{});ids={aliases.get(i,i) for i in e['substantiates']}
            if not scope.get('complete',True) and not positive_scope_complete(scope,ids):return 'not-analyzed'
            if any(i in scope['ambiguous'] for i in set(e['substantiates'])|ids):return 'ambiguous-identity'
            by_id=scope.get('_observations_by_id')
            observations=(o for identifier in ids for o in by_id.get(identifier, ())) if by_id is not None else (
                o for o in scope['observations'] if o['id'] in ids)
            if not any(any(loc['path']==relative and loc['anchor']==e['description']
                           for loc in o.get('occurrences',[o])) for o in observations):return 'changed'
        if entry['hash']==e['content_hash']:return 'unchanged'
        if method in DISCOVERY_METHODS and e['description'] in anchors:return 'anchor-valid-file-changed'
    except (OSError,UnicodeError,KnowledgeError):return 'not-verifiable'
    return 'changed'


def _evidence_source(root, relative, scope, wanted):
    if any(part.casefold() == RUNTIME_DIR for part in Path(relative).parts):
        return 'not-analyzed'
    if scope is not None and scope['snapshot'].get('primary_ref'):
        snapshot=scope['snapshot'];config=snapshot['policy']
        entry=snapshot['files'].get(relative)
        if entry is None:return 'missing'
    else:
        path = safe_path(Path(root)/relative)
        if not path.is_file() or path.is_symlink():return 'missing'
        if scope is None:
            config = source_reader.policy(root,LIMIT)
            entry = source_reader.fingerprint(path,config)
        else:
            snapshot = scope['snapshot']
            config = snapshot['policy']
            entry = snapshot['files'].get(relative)
            if entry is None:return 'not-analyzed'
    if entry['status']=='blocked':
        return 'not-verifiable'
    text, metadata = source_reader.read(root,relative,entry,config)
    if metadata['partial']:
        return 'not-analyzed'
    return entry, {line for raw in text.splitlines() if (line := raw.strip()) in wanted} if wanted else set()


def positive_scope_complete(scope,identifiers):
    """Positive syntax proof tolerates unrelated data gaps, never missing code."""
    if scope['snapshot'].get('coverage_errors'):return False
    by_id=scope.get('_observations_by_id')
    observations=(o for identifier in identifiers for o in by_id.get(identifier, ())) if by_id is not None else (
        o for o in scope['observations'] if o['id'] in identifiers)
    projects={o['project'] for o in observations}
    if not projects:return False
    if '_incomplete_projects' in scope:return not projects.intersection(scope['_incomplete_projects'])
    coverage=scope.get('verification_coverage',scope['snapshot']['files'])
    return all(p in coverage and coverage[p].get('processing_status')=='processed' and coverage[p]['status'] not in ('blocked','excluded')
               for p,e in scope['snapshot']['files'].items() if p.endswith(('.cs','.csproj')) and e['partition'] in projects)


def freshness(root,claim,records,scope=None,db=None,*,evidence=None,evidence_checks=None,source_cache=None):
    if evidence is None:
        evidence=scope['_evidence_by_id'] if scope is not None and scope.get('_identity_records') is records else {e['id']:e for e in records['evidence']}
    if any(evidence[i]['provenance']['method'] in DISCOVERY_METHODS for i in claim['evidence'] if i in evidence):
        scope=scope if scope is not None else analysis_scope(root,db=db)
        scope=identity_scope(scope,records)
    checks = {} if evidence_checks is None else evidence_checks
    results = {}
    for i in claim['evidence']:
        if i not in evidence:continue
        if i not in checks:checks[i]=fresh_evidence(root,evidence[i],scope,db=db,source_cache=source_cache)
        results[i]=checks[i]
    good=CURRENT_EVIDENCE
    native=any(isinstance(evidence[i]['source'],dict) and evidence[i]['source'].get('kind')=='confluence' for i in results)
    valid=[i for i,v in results.items() if v in good and evidence[i]['status']=='active']
    trusted=bool(valid) if native else bool(results) and len(valid)==len(results)
    if native and claim['status']=='CONFIRMED':
        qualifying=[i for i in valid if evidence[i]['type'] in (('direct-authoritative',) if claim['type']=='business_rule' else ('direct-authoritative','direct-technical'))
                    and not (isinstance(evidence[i]['source'],dict) and evidence[i]['source'].get('role')=='implementation')]
        trusted=bool(qualifying)
    return {'trusted':trusted,'evidence':results,'policy':'independent current registered evidence; confidence unchanged; no live Confluence verification' if native else 'all supporting evidence current; confidence unchanged',
            **({'evidence_scopes':{i:evidence[i]['source'].get('role','documentation') if isinstance(evidence[i]['source'],dict) and evidence[i]['source'].get('kind')=='confluence' else 'local-source' for i in results}} if native else {})}


def identity_scope(scope,records):
    from .persistence_identity import CanonicalIndex, describe
    if scope.get('_identity_records') is records:return scope
    canonical = CanonicalIndex(records)
    aliases = dict(scope.get('identity_aliases', {}))
    by_id = {}
    for observation in scope['observations']:
        by_id.setdefault(observation['id'], []).append(observation)
        known = canonical.match(observation) if describe(observation) is not None else None
        if known:aliases[known['id']] = observation['id']
    coverage = scope.get('verification_coverage', scope['snapshot']['files'])
    incomplete = {e['partition'] for path, e in scope['snapshot']['files'].items()
                  if file_cache.code_file(path) and (path not in coverage or not file_cache.verified(coverage[path]))}
    anchors = {}
    for evidence in records['evidence']:
        path = evidence['source']
        if isinstance(path, dict):
            path = path.get('reference')
        if evidence['provenance']['method'] in DISCOVERY_METHODS and isinstance(path, str):
            anchors.setdefault(Path(path).as_posix(), set()).add(evidence['description'])
    dependents = {}
    by_statement = {}
    for claim in records['claims']:
        by_statement.setdefault(claim['statement'], []).append(claim)
        for dependency in claim['depends_on']:
            dependents.setdefault(dependency, []).append(claim['id'])
    return {**scope, 'identity_aliases': aliases, '_identity_records': records, '_canonical_index': canonical,
            '_observations_by_id': by_id, '_incomplete_projects': incomplete, '_dependents': dependents,
            '_evidence_sources': {}, '_evidence_anchors': anchors,
            '_evidence_by_id': {e['id']: e for e in records['evidence']},
            '_claims_by_id': {c['id']: c for c in records['claims']}, '_claims_by_statement': by_statement}


def analysis_scope(root,snapshot=None,*,db=None):
    """One complete included-scope analysis for ambiguity-sensitive reads."""
    lf_hashes={}
    snapshot=snapshot if snapshot is not None else discovery_source.inventory(root,lf_hashes=lf_hashes)
    by_file = {}
    coverage = {}
    complete = not snapshot.get('coverage_errors')
    cached={}
    if db is not None and file_cache.exists(db):
        project=db.execute("SELECT value FROM metadata WHERE key='project'").fetchone()[0]
        paths={p for p in snapshot['files'] if file_cache.code_file(p)}
        # Only use normalized hashes proven from this inventory's actual bytes.
        # The cached lexical observations retain the live raw content hashes.
        normalized={**snapshot,'files':{p:dict(e,hash=lf_hashes[p]) if p in lf_hashes else e
                                         for p,e in snapshot['files'].items()}} if lf_hashes else None
        cached=file_cache.compatible(db,project,snapshot,paths,file_cache.configuration(snapshot),lambda:None,normalized=normalized)
    for path, original in sorted(snapshot['files'].items()):
        entry = coverage[path] = dict(original)
        if entry['status'] == 'blocked':
            complete = False
            continue
        # Only .cs / .csproj emit identity observations. Other files remain
        # hashed in the inventory, and direct evidence is checked when used.
        # Do not claim exhaustive coverage of unparsed files.
        if not file_cache.code_file(path):
            complete=False
            continue
        if path in cached:
            # Inventory binds the entire file hash; the cache independently
            # binds project, configuration, partition and observation checksum.
            # Evidence anchors are still verified against current bytes later.
            by_file[path]=cached[path]
            entry.update(status='partial',processing_status='processed')
            continue
        try:
            entry['_source_policy'] = snapshot['policy']
            by_file[path], entry['status'], _ = discovery_source.extract(root,path,entry)
        except (OSError,UnicodeError,KnowledgeError):
            entry['status'] = 'blocked'
            complete = False
        if entry.get('processing_status') == 'partial':
            complete = False
    observations, ambiguous = discovery_source._group_observations(by_file)
    return {'snapshot': snapshot, 'observations': observations, 'ambiguous': ambiguous,
            'complete': complete, 'verification_coverage': coverage}
