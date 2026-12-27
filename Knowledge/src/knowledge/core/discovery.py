"""Bounded discovery execution, checkpoint recovery and durable scan artifacts."""
from pathlib import Path
import re
import time
from .util import digest, loads, require, KnowledgeError
from .storage_codec import pack, pack_candidate
from . import lifecycle as life
from . import source_reader
from . import discovery_source, discovery_freshness, discovery_reconciliation
from .discovery_source import VERSION
from . import discovery_checkpoint as scan_checkpoint
from . import discovery_cache as file_cache
from . import discovery_history as scan_history

RESUME_CONTRACT = 'lexical-scan-v1'


def _historical_baseline(db, snapshot, context=None):
    context = context or file_cache.configuration(snapshot)
    for _, old in scan_history.scan_rows(db, full=True, complete=True, extractor=VERSION, newest=True):
        if old.get('ambiguous') or file_cache.configuration(old['snapshot']) != context:
            continue
        discovery_source._validate_snapshot(old['snapshot'])
        return old
    return None


def _cached_scope(db, project, state, by_file, *, dependencies=False, root=None):
    snapshot = state['snapshot']
    outside = {p for p in snapshot['files'] if file_cache.code_file(p) and p not in state['coverage']}
    context = file_cache.configuration(snapshot)
    cached = file_cache.compatible(db, project, snapshot, outside, context, lambda: _historical_baseline(db, snapshot))
    reused = {}
    if previous_context := state.get('recovery_cache_context'):
        reused = file_cache.compatible(db, project, snapshot, outside - cached.keys(), previous_context,
                                       lambda: _historical_baseline(db, snapshot, previous_context))
        cached.update(reused)
    extracted_dependencies = []
    if dependencies:
        # Partition metadata contributes its own observations. A cold capture
        # can check that bounded prerequisite without analyzing unrelated code.
        projects = {e['partition'] for p, e in state['coverage'].items() if file_cache.code_file(p)}
        for path in sorted((outside - cached.keys()) & projects):
            entry = snapshot['files'][path]
            if entry['status'] != 'not-analyzed':
                continue
            dependency = dict(snapshot=snapshot, coverage={path: dict(entry)})
            observations = discovery_source._extract_path(root, dependency, path)
            extracted_dependencies.append(path)
            if file_cache.verified(dependency['coverage'][path]):
                cached[path] = observations
    missing = sorted(outside - cached.keys())
    observations, ambiguous = discovery_source._group_observations({**cached, **by_file})
    ambiguous.update({identifier: ambiguous.get(identifier, []) for identifier in state.get('ambiguous', [])})
    state['identity_verification'] = {
        'complete': not missing, 'cached_files': len(cached) - sum(p in cached for p in extracted_dependencies),
        'missing_files': missing, 'ambiguous_ids': sorted(ambiguous), 'unrelated_files_extracted': 0,
        'dependency_files_extracted': extracted_dependencies,
    }
    covered = {'status': 'analyzed', 'processing_status': 'processed'}
    coverage = dict.fromkeys(cached, covered)
    coverage.update(state['coverage'])
    return {'snapshot': snapshot, 'observations': observations, 'ambiguous': ambiguous,
            'complete': state['complete'] and not missing, 'verification_coverage': coverage,
            'cached_sources': cached, 'cache_context': context, 'recovery_cache_sources': reused}


def incremental_scope(db, state, by_file=None):
    """Join exact, configuration-bound file observations and verify identities globally."""
    project = db.execute("SELECT value FROM metadata WHERE key='project'").fetchone()[0]
    if by_file is None:
        # Completed incremental artifacts keep raw observations via the cache.
        # Rebuild legacy aggregate occurrences if their identities were retained.
        by_file = file_cache.historical_observations(state)
        by_file.update(file_cache.compatible(db, project, state['snapshot'],
                       {p for p in state['coverage'] if file_cache.code_file(p)},
                       file_cache.configuration(state['snapshot']), lambda: None))
    scope = _cached_scope(db, project, state, by_file)
    verification = state['identity_verification']
    gaps = [{'path': path, 'reason': 'missing compatible cached analysis; explicitly run a full knowledge_scan or submit reviewed candidates',
             'capability': 'incremental-global-identity'} for path in verification['missing_files']]
    gaps.extend({'id': o['id'], 'path': o['path'], 'reason': 'identity is ambiguous against current cached or changed source; withheld',
                 'capability': 'incremental-global-identity'} for o in state['observations'] if o['id'] in scope['ambiguous'])
    state['gaps'] = [gap for gap in state.get('gaps', []) if gap.get('capability') != 'incremental-global-identity'] + gaps
    return scope


def _selected_paths(root, snap, incremental):
    selected=None
    if incremental:
        require(snap['delta'] is not None,'incremental-requires-git-range')
        changed=discovery_source.git_process(root,'diff','--name-only','-z','--no-renames',snap['delta']['base'],snap['delta']['head'])
        require(changed.returncode==0,'invalid-git-range-or-checkout')
        selected=set(changed.stdout.decode('utf-8').split('\0'))-{''}
        selected.update(item['path'] for item in snap['dirty'])
    return selected


def _branch(root, snapshot):
    return discovery_source.git(root, 'symbolic-ref', '--quiet', 'HEAD') if snapshot['revision'] else None


def _initial_coverage(state):
    selected = set(state['scope_paths']) if state.get('incremental') else None
    return {p: dict(e) for p, e in state['snapshot']['files'].items() if selected is None or p in selected}


def _scan_progress(state, paths, retried=None):
    snap = state['snapshot']
    remaining = state['counters']['remaining_files']
    state['processing_complete'] = remaining == 0
    state['complete'] = remaining == 0 and not snap.get('coverage_errors') and not any(
        state['counters'][key] for key in ('failed_files', 'partially_processed_files'))
    state['state'] = 'IN_PROGRESS' if remaining else 'COMPLETED' if state['complete'] else 'COMPLETED_WITH_GAPS'
    state['semantic_coverage_complete'] = False
    state['source_verified'] = False
    state['work'] = {'version': 1, 'extracted_this_call': len(paths), 'paths_this_call': paths,
                     'durable_extracted_files': len(state['coverage']) - remaining, 'remaining_files': remaining,
                     'enumeration_and_hashing': 'exact bytes checked at extraction and authoritative snapshot boundaries'}
    if retried is not None:
        state['work']['retried_blocked_files'] = retried


def _coverage_bucket(entry):
    status = entry['status']
    if status == 'excluded': return 'classified_excluded_files'
    if status == 'blocked': return 'failed_files'
    if status == 'not-analyzed': return 'remaining_files'
    if entry.get('processing_status') == 'partial': return 'partially_processed_files'
    return 'processed_files'


def _coverage_transition(state, before, after):
    counters = state['counters']
    previous, current = _coverage_bucket(before), _coverage_bucket(after)
    counters[previous] -= 1
    counters[current] += 1
    counters['eligible_files'] += (previous == 'classified_excluded_files') - (current == 'classified_excluded_files')
    counters['pending_retries'] += (current == 'failed_files' and after.get('retry_eligible', False)) - (
        previous == 'failed_files' and before.get('retry_eligible', False))


def _replay(state, delta, index, by_file):
    if 'coverage' not in state:
        state['coverage'] = _initial_coverage(state)
    if 'counters' not in state:
        state['counters'] = coverage_counters(state)
    for path, entry, observations in delta['updates']:
        expected = state['snapshot']['files'].get(path)
        require(expected is not None and path in state['coverage'] and entry['hash'] == expected['hash'],
                'corrupt-scan-checkpoint')
        require(all(o['path'] == path and o['content_hash'] == expected['hash'] for o in observations),
                'corrupt-scan-checkpoint')
        _coverage_transition(state, state['coverage'][path], entry)
        state['coverage'][path] = entry
        by_file[path] = observations
        discovery_source.aggregate_observations(state, [dict(o) for o in observations], path, index)
    _scan_progress(state, delta['paths'], delta.get('retried'))
    state.update(delta.get('details', {}))


def _load_checkpoint(db, scan_id, by_file=None):
    index = None
    if by_file is None:
        by_file = {}

    def replay(state, delta):
        nonlocal index
        if index is None:
            index = {o['id']: o for o in state['observations']}
            if 'coverage' in state:
                by_file.update(file_cache.historical_observations(state))
        _replay(state, delta, index, by_file)

    return scan_checkpoint.load(db, scan_id, replay)


def _stored_scan(db, scan_id):
    row = db.execute('SELECT payload FROM scans WHERE id=?', (scan_id,)).fetchone()
    return row[0] if row else None


def _retry_busy(operation):
    # A SQLite BUSY commit is rolled back when the connection closes. Retry the
    # same durable operation without repeating extraction or widening timeouts.
    delays = (.025, .075, .150)
    for delay in delays:
        try:
            return operation()
        except KnowledgeError as error:
            if error.code != 'store-busy-retry':
                raise
            time.sleep(delay)
    return operation()


class ScanSession:
    # One bounded, reusable source snapshot owned by a scan execution.

    def __init__(self, store):
        self.store = store
        self.state = None
        self.generation = None
        self.by_file = {}

    def prepare_resume(self, scan_id, base, head, incremental):
        """Verify and retain the durable state before the worker may extract."""
        require(scan_id is not None, 'unknown-scan')
        self._open(scan_id, base, head, False, incremental, verify_resume=True)

    def prepare_recovery(self, parent, base, head, incremental):
        """Use a separate, deterministic checkpoint for compatible gap recovery."""
        self._open(None, base, head, False, incremental, parent=parent)
        return self.state['id']

    def _open(self, scan_id, base, head, restart, incremental, verify_resume=False, parent=None,
              automatic=False, snapshot=None, selected=None):
        from .access import require_maintainer
        from .persistence_identity import LEGACY, POLICY
        from uuid import uuid4

        require_maintainer()
        root = self.store.project.root
        if not automatic:
            # A store may have been created before git init. Anchor an empty
            # store before writing its first resumable discovery checkpoint.
            from .repository_binding import baseline, guard
            with self.store.observation_connection() as db:
                unbound=baseline(db) is None
            if unbound and discovery_source.git(root,'rev-parse','--verify','HEAD^{commit}'):
                with self.store.connection(True) as db:
                    guard(self.store,db)
        snap = snapshot if automatic else discovery_source.inventory(root, base, head)
        self.branch = snap['primary_ref'] if automatic else _branch(root, snap)
        chosen = selected if automatic else _selected_paths(root, snap, incremental)
        provided = scan_id
        if parent:
            scan_id = digest(['gap-recovery-v1', self.store.project.identity, parent, snap['identity'], snap['delta']])
        elif scan_id is None or restart:
            scan_id = digest([self.store.project.identity, snap['identity'], snap['delta'], VERSION]
                             + (['incremental-v1', sorted(chosen)] if incremental else [])
                             + (['automatic-v1', self.branch] if automatic else [])
                             + ([uuid4().hex] if restart else []))
        with self.store.connection() as db:
            require(life.enabled(db), 'upgrade-required')
            if not automatic:
                from .repository_binding import guard
                guard(self.store,db)
            if verify_resume:
                scan_checkpoint.verify_schema(db)
            persisted = _load_checkpoint(db, scan_id, self.by_file)
            self.stored_scan = _stored_scan(db, scan_id)
            terminal = scan_history.decode(db, scan_id, self.stored_scan) if self.stored_scan and not persisted else None
            if parent and not (persisted or terminal):
                prior_payload = _stored_scan(db, parent)
                require(prior_payload is not None, 'unknown-scan', {'scan_id': parent})
                prior = scan_history.decode(db, parent, prior_payload)
                state = self._recover_state(prior, scan_id, snap, chosen, incremental)
        if persisted:
            state, self.generation = persisted
        elif self.stored_scan:
            state = terminal
            self.by_file.update(file_cache.historical_observations(state))
        elif not parent:
            require(not provided or restart, 'unknown-scan')
            state = dict(id=scan_id, extractor=VERSION, identity_policy=POLICY, resume_contract=RESUME_CONTRACT, snapshot=snap,
                         observations=[], candidates=[], captured_at=life.now(), complete=False)
            if incremental:
                state.update(incremental=True, scope_paths=sorted(chosen))
            if automatic:
                state.update(automatic=True)
        if verify_resume:
            saved = state['snapshot']
            require(state['id'] == scan_id, 'corrupt-scan-checkpoint')
            require(state.get('resume_contract', 'lexical-scan-v1') == RESUME_CONTRACT, 'incompatible-scan-resume-contract')
            require(state.get('identity_policy', LEGACY) in (POLICY, LEGACY), 'incompatible-scan-identity-policy')
            require(state['extractor'] == VERSION, 'stale-extractor-restart-required')
            require(saved['policy'] == snap['policy'], 'stale-discovery-policy')
            require(saved.get('delta') == snap.get('delta'), 'scan-range-mismatch-restart-required')
            require(saved['revision'] == snap['revision'], 'stale-scan-git-revision')
            require('git_branch' in state or snap['revision'] is None, 'scan-git-branch-unverified')
            require(state.get('git_branch') == self.branch, 'stale-scan-git-branch')
        require(state['snapshot']['identity'] == snap['identity'], 'stale-scan-restart-required')
        if verify_resume and incremental:
            require(state.get('scope_paths') == sorted(chosen), 'scan-scope-mismatch-restart-required')
        if verify_resume and not persisted:
            # Older monolithic artifacts have no envelope checksum. Check their
            # coverage against the source just verified before retaining work.
            paths = snap['files'].keys() if not incremental else snap['files'].keys() & chosen
            coverage = state['coverage']
            require(coverage.keys() == paths and all(
                entry['hash'] == snap['files'][path]['hash'] for path, entry in coverage.items()),
                'corrupt-scan-checkpoint')
        require(state['extractor'] == VERSION, 'stale-extractor-restart-required')
        if base or head:
            require(state['snapshot']['delta'] == snap['delta'], 'scan-range-mismatch-restart-required')
        require(bool(state.get('incremental')) == incremental and bool(state.get('automatic')) == automatic,
                'scan-scope-mismatch-restart-required')
        require(state.get('git_branch', self.branch) == self.branch, 'stale-scan-restart-required')
        state['git_branch'] = self.branch
        self.initial = None
        if not persisted:
            if self.stored_scan:
                # A legacy partial artifact can start a new provisional chain.
                from copy import deepcopy
                if any(entry['status'] in ('not-analyzed','blocked') for entry in state['coverage'].values()):
                    self.initial = deepcopy({k: v for k, v in state.items() if k != 'snapshot'})
                    self.initial['snapshot'] = state['snapshot']
            elif parent:
                from copy import deepcopy
                self.initial = deepcopy({k: v for k, v in state.items() if k != 'snapshot'})
                self.initial.update(snapshot=snap, counters=coverage_counters(state))
            else:
                self.initial = dict(state, observations=[], candidates=[])
        if 'coverage' not in state:
            state['coverage'] = _initial_coverage(state)
        if not persisted:
            state['counters'] = coverage_counters(state)
        self.state = state
        self.arguments = (base, head, incremental)
        self.index = {o['id']: o for o in state['observations']}
        self.pending = iter(self._pending())
        self.reusable = {}
        if automatic and not incremental:
            with self.store.observation_connection() as db:
                paths={p for p,e in state['coverage'].items() if p.endswith('.cs') and e['status']=='not-analyzed'}
                if paths:
                    self.reusable=file_cache.compatible(db,self.store.project.identity,snap,paths,
                        file_cache.configuration(snap),lambda:None)
        self.completed_recovery = bool(parent and terminal)

    def _recover_state(self, prior, scan_id, snap, chosen, incremental):
        from copy import deepcopy
        from .persistence_identity import POLICY

        old = prior['snapshot']
        hint = {'scan_id': prior['id'], 'next_action': 'Restore the expected source and policy or explicitly start a fresh scan.'}
        require(prior.get('state') == 'COMPLETED_WITH_GAPS' and prior.get('source_verified'),
                'scan-recovery-requires-verified-gaps', hint)
        require(prior.get('resume_contract', 'lexical-scan-v1') == RESUME_CONTRACT and
                prior.get('identity_policy') == POLICY and prior['extractor'] == VERSION,
                'incompatible-scan-recovery-extractor', hint)
        additions = snap['files'].keys() - old['files'].keys()
        require(bool(prior.get('incremental')) == incremental and old['delta'] == snap['delta']
                and old['revision'] == snap['revision'] and prior.get('git_branch') == self.branch
                and (not incremental or set(prior.get('scope_paths', [])) == chosen - additions),
                'scan-recovery-scope-or-revision-changed', hint)
        formerly_filtered = {item['path'] for item in old['exclusions']
                             if item.get('rule') == 'default-extension/generated/credential-filter'}
        newly_supported = {path for path in additions if old['policy'].get('reader') == 'source-reader-v1'
                           and path in formerly_filtered and (Path(path).suffix.casefold() == '.jsonc'
                           or source_reader.json_source.dialect(path, snap['policy']) == source_reader.json_source.DOTNET)}
        require(not old.get('coverage_errors') and not snap.get('coverage_errors')
                and old['files'].keys() <= snap['files'].keys() and additions == newly_supported,
                'scan-recovery-inventory-changed', hint)
        allowed_drift = {'reader', 'json_dialects', 'suffixes'}
        require({k:v for k,v in old['policy'].items() if k not in allowed_drift} ==
                {k:v for k,v in snap['policy'].items() if k not in allowed_drift}
                and old['policy'].get('reader') in ('source-reader-v1', source_reader.VERSION),
                'scan-recovery-policy-incompatible', hint)
        recovered = []
        coverage = deepcopy(prior['coverage'])
        for path, current in snap['files'].items():
            if path in additions:
                if not incremental or path in chosen:
                    coverage[path] = dict(current)
                    if current['status'] == 'not-analyzed':
                        recovered.append(path)
                continue
            previous = old['files'][path]
            entry = coverage.get(path)
            failed = entry is not None and entry['status'] == 'blocked'
            changed = current['hash'] != previous['hash']
            require(not changed or failed, 'scan-recovery-successful-source-changed', {**hint, 'path': path})
            require(all(current.get(key) == previous.get(key) for key in
                        ('partition', 'partition_ambiguous', 'head_blob')), 'scan-recovery-ownership-changed', hint)
            structured = Path(path).suffix.casefold() in ('.json', '.jsonc')
            dialect_changed = structured and (
                source_reader.json_source.dialect(path, old['policy']) != source_reader.json_source.dialect(path, snap['policy']))
            policy_changed = structured and old['policy'].get('reader') != snap['policy'].get('reader')
            if entry is not None and (dialect_changed or (failed and (changed or policy_changed or entry.get('retry_eligible')))):
                require(not changed or (not file_cache.code_file(path) and not path.endswith(('.props', '.targets', '.sln', '.config'))),
                        'scan-recovery-code-context-changed', {**hint, 'path': path})
                if current['status'] != 'not-analyzed' or current['hash'] is None:
                    require(failed and current['status'] == 'blocked', 'scan-recovery-source-unavailable', {**hint, 'path': path})
                    if current != previous:
                        coverage[path] = dict(current)
                    continue
                coverage[path] = dict(current)
                recovered.append(path)
            else:
                require(current == previous and snap.get('index_blobs', {}).get(path) == old.get('index_blobs', {}).get(path),
                        'scan-recovery-successful-source-binding-changed', {**hint, 'path': path})
        require(recovered, 'scan-recovery-no-eligible-files', {
            'scan_id': prior['id'], 'next_action': 'Correct failed source syntax or update its extraction policy before recovery.'})
        recovered_set = set(recovered)
        require(not any(o['path'] in recovered_set or any(l['path'] in recovered_set for l in o.get('occurrences', []))
                        for o in prior['observations']), 'scan-recovery-observations-require-fresh', hint)
        by_file = file_cache.historical_observations(prior)
        require(not (prior.get('ambiguous') and incremental), 'scan-recovery-observations-require-fresh', hint)
        self.by_file.update(by_file)
        cache_context = {}
        previous_context = file_cache.configuration(old)
        require(file_cache.configuration(snap, old['policy']) == previous_context,
                'scan-recovery-code-context-changed', hint)
        if incremental and previous_context != file_cache.configuration(snap):
            cache_context['recovery_cache_context'] = previous_context
        return {**{k: deepcopy(prior[k]) for k in ('observations', 'ambiguous', 'gaps') if k in prior},
                **({'scope_paths': sorted(chosen), 'incremental': True} if incremental else {}),
                **cache_context,
                'id': scan_id, 'recovery_of': prior['id'], 'extractor': VERSION,
                'identity_policy': POLICY, 'resume_contract': RESUME_CONTRACT, 'snapshot': snap,
                'coverage': coverage, 'candidates': list(prior['candidates']), 'captured_at': life.now(), 'complete': False,
                'recovery_paths': sorted(recovered)}

    def _pending(self):
        return sorted((p for p, e in self.state['coverage'].items() if e['status'] == 'not-analyzed'),
                      key=lambda p: (not p.endswith(('.csproj', '.cs')), p))

    def scan(self, scan_id=None, max_files=50, base=None, head=None, restart=False, incremental=False,
             retry_blocked=False, details=False, reconcile_result=False):
        from .access import require_maintainer
        from itertools import islice
        require_maintainer()
        require(type(max_files) is int and 1 <= max_files <= 10000, 'invalid-scan-bound')
        require(not retry_blocked or (scan_id is not None and not restart), 'retry-blocked-requires-current-scan-id')
        if self.state is None:
            self._open(scan_id, base, head, restart, incremental)
        else:
            require(scan_id == self.state['id'] and not restart and (base, head, incremental) == self.arguments,
                    'scan-execution-binding-mismatch')
        state = self.state
        if self.completed_recovery:
            result = {'ok': True, **state, 'work': {**state['work'], 'extracted_this_call': 0, 'paths_this_call': []}}
            if reconcile_result:
                result['reconciliation'] = reconcile(self.store, state['id'])
            return result
        root = self.store.project.root
        snap = state['snapshot']
        retried = []
        if retry_blocked:
            for path, entry in state['coverage'].items():
                original = snap['files'][path]
                if entry['status'] == 'blocked' and entry.get('retry_eligible', True) and original['status'] != 'blocked' and original.get('hash') is not None:
                    retried_entry = dict(entry, status='not-analyzed', reason='explicit retry after observation')
                    _coverage_transition(state, entry, retried_entry)
                    state['coverage'][path] = retried_entry
                    retried.append(path)
            self.pending = iter(self._pending())
        paths = list(islice(self.pending, max_files))
        updates = []
        inputs=discovery_source.primary_blobs(root,{p:state['coverage'][p] for p in paths}) if snap.get('primary_ref') else ((p,None) for p in paths)
        for path,raw in inputs:
            before = dict(state['coverage'][path])
            if path in self.reusable and raw is not None:
                # Reverify current primary bytes and decode metadata; reuse
                # only observations sealed to this exact file/configuration.
                try:
                    _,metadata=source_reader.read(root,path,before,snap['policy'],raw=raw)
                    require(not metadata['partial'],'cached-source-partial')
                except (OSError,UnicodeError,KnowledgeError):
                    observations=discovery_source._extract_path(root,state,path,raw=raw)
                else:
                    observations=self.reusable[path]
                    state['coverage'][path].update(metadata,processing_status='processed',status='partial',
                        reason='lexical extraction only; no Roslyn symbol resolution, preprocessor or runtime proof')
                    state['reused_code_files']=state.get('reused_code_files',0)+1
            else:
                observations = discovery_source._extract_path(root, state, path,raw=raw) if raw is not None else discovery_source._extract_path(root, state, path)
            after = state['coverage'][path]
            _coverage_transition(state, before, after)
            updates.append((path, after, observations))
            self.by_file[path] = observations
            discovery_source.aggregate_observations(state, [dict(o) for o in observations], path, self.index)
        updates.extend((p, state['coverage'][p], []) for p in retried if state['coverage'][p]['status'] == 'not-analyzed')
        _scan_progress(state, paths, len(retried) if retry_blocked else None)
        reconciliation = None
        if not state['processing_complete']:
            diagnostic = {'reused_code_files':state['reused_code_files']} if 'reused_code_files' in state else {}
            if details:
                with self.store.connection() as db:
                    records = self.store._records(db)
                    scope = discovery_freshness.identity_scope(_scan_scope(db,state,self.by_file), records)
                    state['impact'] = discovery_reconciliation._scan_impact(self.store, db, state, records, scope)
                    diagnostic.update({key: state[key] for key in ('impact','identity_verification','gaps') if key in state})
            delta = {'paths': paths, 'updates': updates, 'retried': len(retried) if retry_blocked else None}
            if diagnostic:
                delta['details'] = diagnostic
            encoded = scan_checkpoint.encode(state['id'], self.generation, self.initial, delta)
            def append():
                with self.store.discovery_checkpoint_connection() as db:
                    if self.generation is None:
                        require(_stored_scan(db, state['id']) == self.stored_scan, 'concurrent-scan-checkpoint-changed')
                    return scan_checkpoint.append(db, state['id'], self.generation, encoded)

            self.generation = _retry_busy(append)
            self.initial = None
        else:
            state, reconciliation = _retry_busy(lambda: self._complete(base, head, reconcile_result))
            self.state = state
        result = {'ok': True, **state}
        if reconciliation is not None:
            result['reconciliation'] = reconciliation
        return result

    def _complete(self, base, head, reconcile_result):
        state = dict(self.state, candidates=list(self.state['candidates']))
        root = self.store.project.root
        snap = state['snapshot']
        with self.store.discovery_completion_connection() as db:
            require(life.enabled(db), 'upgrade-required')
            require(_stored_scan(db, state['id']) == self.stored_scan and scan_checkpoint.generation(db, state['id']) == self.generation,
                    'concurrent-scan-checkpoint-changed')
            records = self.store._records(db)
            states = life.latest(db)
            scope = discovery_freshness.identity_scope(_scan_scope(db, state, self.by_file), records)
            new_queue, receipts, refreshes, cache_rows = discovery_reconciliation._prepare_completion(self.store, db, state, self.by_file, records, states, scope)
            reconciliation = discovery_reconciliation._reconcile(self.store, db, state, records, states, scope) if reconcile_result else None
            state['source_verified'] = True
            payload, blocks = scan_history.prepare(db, state)
            if snap.get('primary_ref'):
                from . import repository_binding
                require(repository_binding.remote_key(root)==self.expected_remote,
                        'repository-remote-changed-during-scan')
                repository_binding.verify(root,repository_binding.baseline(db),snap['revision'],allow_remote_change=True)
                require(discovery_source.primary_current(root,snap),'source-changed-during-scan-restart')
            else:
                from .repository_binding import guard
                guard(self.store,db)
                current = discovery_source.inventory(root, base, head)
                require(current['identity'] == snap['identity'] and (not (base or head) or current['delta'] == snap['delta'])
                        and _branch(root, current) == self.branch, 'source-changed-during-scan-restart')
            replacements={row['replacement'] for row in refreshes}
            db.executemany('INSERT INTO queue VALUES (?,?,?,NULL)',
                           ((cid,pack_candidate(db,raw,cid in replacements),status) for cid,raw,status in new_queue))
            db.executemany('INSERT OR IGNORE INTO metadata VALUES (?,?)', ((key,pack_candidate(db,raw,loads(raw)['candidate'] in replacements)) for key,raw in receipts))
            discovery_reconciliation._write_refreshes(db, refreshes)
            if cache_rows is not None:
                file_cache.save(db, *cache_rows)
            scan_history.write_blocks(db, blocks)
            scan_checkpoint.publish(db, state['id'], self.generation, payload)
            if snap.get('primary_ref'):
                repository_binding.publish(db,snap['revision'],self.expected_remote)
        return state, reconciliation


def scan(store, scan_id=None, max_files=50, base=None, head=None, restart=False, incremental=False,
         retry_blocked=False):
    return ScanSession(store).scan(scan_id, max_files, base, head, restart, incremental, retry_blocked, details=True)


def automatic_scan(store, max_files=100, *, expected_primary=None):
    """Discover the remote default's committed objects without reading the feature tree."""
    from .access import require_maintainer
    from .execution_lock import ProjectExecutionLock
    require_maintainer()
    require(type(max_files) is int and 1 <= max_files <= 10000, 'invalid-scan-bound')
    if not store.path.exists():
        return {'ok': True, 'state': 'SKIPPED', 'reason': 'knowledge-store-absent'}
    root=store.project.root
    lease=ProjectExecutionLock(root).acquire()
    try:
        from . import repository_binding
        with store.observation_connection() as db:
            binding=repository_binding.baseline(db)
            if binding is None:repository_binding.require_enrolled(store,db)
        if binding is None and discovery_source.git(root,'rev-parse','--verify','HEAD^{commit}'):
            with store.connection(True) as db:
                binding=repository_binding.baseline(db)
        expected_remote=repository_binding.remote_key(root)
        if expected_primary is not None:
            require(discovery_source.primary_head(root)[:2]==expected_primary,
                    'primary-publication-source-changed')
        ref,revision,remote=discovery_source.primary_head(root,refresh=True,binding=binding)
        if expected_primary is not None:
            require((ref,revision)==expected_primary and discovery_source.primary_head(root)[:2]==expected_primary,
                    'primary-publication-source-changed')
        require(repository_binding.remote_key(root)==expected_remote,'repository-remote-changed-during-fetch')
        if revision is None:
            return {'ok':True,'state':'SKIPPED','reason':'primary-branch-unavailable'}
        if remote=='fetched':
            _retry_busy(lambda:store.record_primary_fetch(ref,revision,expected_remote))
        result={'ok':True,'branch':ref,'revision':revision,'remote':remote,'semantic_coverage_complete':False}
        with store.observation_connection() as db:
            require(life.enabled(db),'upgrade-required')
            previous=next((old for _,old in scan_history.scan_rows(db,extractor=VERSION,newest=True)
                           if old.get('source_verified') and old['snapshot'].get('primary_ref')==ref),None)
            before=previous['snapshot'] if previous else None
            if before:discovery_source._validate_snapshot(before)
            unchanged=bool(before and before['revision']==revision and before['policy']==discovery_source.inventory_policy(root))
            if unchanged:
                unchanged_result={**result,'state':'SKIPPED','reason':'unchanged-source','scan_id':previous['id'],
                        'coverage_complete':previous['complete'],'candidate_count':0,'processed_files':0,'remaining_files':0}
            snap=discovery_source.primary_inventory(root,ref,revision,before) if not unchanged else before
            old_files=before['files'] if before else {}
            changed={p for p in old_files.keys()|snap['files'].keys() if old_files.get(p)!=snap['files'].get(p)}
            result.update(source_identity=snap['identity'],baseline=before['identity'] if before else None,
                          changed_count=len(changed),changed_paths=sorted(p for p in changed if file_cache.code_file(p) and p in snap['files'])[:32])
            incremental=bool(previous and previous['complete'] and file_cache.configuration(before)==file_cache.configuration(snap))
        if unchanged:
            if remote=='fetched' and (binding is None or binding['remote']!=repository_binding.remote_key(root)):
                with store.connection(True, repository_guard=False) as db:
                    repository_binding.verify(root,repository_binding.baseline(db),revision,allow_remote_change=True)
                    require(repository_binding.remote_key(root)==expected_remote,'repository-remote-changed-during-fetch')
                    repository_binding.publish(db,revision,expected_remote)
            return unchanged_result
        if incremental:
            with store.connection() as db:
                # A pending candidate needs a new exact source binding even if
                # its evidence blob was unchanged by this commit.
                links=discovery_reconciliation.candidate_refreshes(db)
                evidence={e['id']:e for e in store._records(db)['evidence']}
                for cid,status,_,item in store._queue_rows(db):
                    if status!='pending' or cid in links or (item.get('source') or {}).get('kind')!='primary-commit':continue
                    for op in item['operations']:
                        payload=op['payload'] or {}
                        if op['kind']=='evidence' and isinstance(payload.get('source'),str):changed.add(payload['source'])
                        if op['kind']=='claims':
                            changed.update(evidence[e]['source'] for e in payload.get('evidence',[])
                                           if e in evidence and isinstance(evidence[e]['source'],str))
                context=file_cache.configuration(snap)
                outside={p for p in snap['files'] if file_cache.code_file(p) and p not in changed}
                cached=file_cache.compatible(db,store.project.identity,snap,outside,context,
                                             lambda:_historical_baseline(db,snap,context))
                changed.update(outside-cached.keys())
        session=ScanSession(store)
        session.expected_remote=expected_remote
        session._open(None,None,None,False,incremental,automatic=True,snapshot=snap,selected=changed if incremental else None)
        while True:
            state=session.scan(session.state['id'],max_files,incremental=incremental)
            if state['processing_complete']:break
        counters=state['counters']
        from collections import Counter
        gap_reasons=Counter((e.get('reason_code') or e.get('reason') or 'unknown')
                            for e in state['coverage'].values() if _coverage_bucket(e) in ('failed_files','partially_processed_files'))
        return {**result,'reused_code_files':state.get('reused_code_files',0),'gap_reasons':dict(gap_reasons.most_common(20)),'state':state['state'],'mode':'incremental' if incremental else 'full',
                'scan_id':state['id'],'coverage_complete':state['complete'],
                'identity_complete':state.get('identity_verification',{}).get('complete',state['complete']),
                'candidate_count':len(state['candidates']),'processed_files':counters['processed_files'],
                'failed_files':counters['failed_files'],'partial_files':counters['partially_processed_files'],
                'remaining_files':counters['remaining_files']}
    finally:
        lease.close()


def current_primary_candidates(store,db,pending):
    """Only candidates actually issued by a verified current primary scan qualify."""
    groups={}
    for cid,item in pending.items():
        source=item.get('source') or {}
        if source.get('kind')=='primary-commit':groups.setdefault(source['identity'],set()).add(cid)
    valid=set()
    if not groups:return valid
    from .repository_binding import guard
    guard(store,db)
    ref,revision,_=discovery_source.primary_head(store.project.root)
    if revision is None:return valid
    config=discovery_source.inventory_policy(store.project.root)
    for _,state in scan_history.scan_rows(db,sources=set(groups),revision=revision,extractor=VERSION):
        snap=state['snapshot']
        if not state.get('source_verified') or snap.get('primary_ref')!=ref or snap['policy']!=config:continue
        discovery_source._validate_snapshot(snap)
        captured=set(state['candidates'])
        from .learning import reviewed_proof
        from .lesson_review import proof as decision_proof
        valid.update(cid for cid in groups[snap['identity']]
                     if pending[cid]['source']['revision']==revision and (cid in captured or reviewed_proof(store.project.root,pending[cid],snap) or decision_proof(store,db,pending[cid],snap,state['captured_at'][:10])))
    return valid


def _scan_scope(db, state, by_file=None):
    if state.get('incremental'):
        return incremental_scope(db, state, by_file)
    return {'snapshot': state['snapshot'], 'observations': state['observations'],
            'ambiguous': dict.fromkeys(state.get('ambiguous', [])), 'complete': state['complete'],
            'verification_coverage': state['coverage']}


def coverage_counters(state):
    from collections import Counter
    entries = list(state['coverage'].values())
    numbers = Counter(_coverage_bucket(entry) for entry in entries)
    excluded = numbers['classified_excluded_files']
    failures = numbers['failed_files']
    partial = numbers['partially_processed_files']
    remaining = numbers['remaining_files']
    processed = numbers['processed_files']
    snapshot=state['snapshot']
    policy_files=sum(e.get('kind','file')=='file' for e in snapshot['exclusions'])
    return {'discovered_files':len(snapshot['files'])+policy_files, 'eligible_files':len(entries)-excluded,
            'policy_excluded_files':policy_files, 'classified_excluded_files':excluded,
            'pruned_directories':sum(e.get('kind')=='directory' for e in snapshot['exclusions']),
            'out_of_scope_files':len(snapshot['files'])-len(entries),
            'processed_files':processed,'partially_processed_files':partial,'failed_files':failures,'remaining_files':remaining,
            'pending_retries':sum(e['status']=='blocked' and e.get('retry_eligible',False) for e in entries)}


def reconcile(store,scan_id):
    with store.connection() as db:
        require(life.enabled(db),'upgrade-required')
        pending=_load_checkpoint(db,scan_id)
        payload=_stored_scan(db,scan_id) if pending is None else None
        require(pending is not None or payload is not None,'unknown-scan')
        scan=pending[0] if pending else scan_history.decode(db, scan_id, payload)
        if scan['snapshot'].get('primary_ref'):
            require(discovery_source.primary_current(store.project.root,scan['snapshot']),'stale-scan-restart-required')
        else:
            current=discovery_source.inventory(store.project.root)
            require(current['identity']==scan['snapshot']['identity'] and
                    ('git_branch' not in scan or _branch(store.project.root,current)==scan['git_branch']),
                    'stale-scan-restart-required')
        records=store._records(db)
        return discovery_reconciliation._reconcile(store, db, scan, records, life.latest(db), discovery_freshness.identity_scope(_scan_scope(db,scan),records))


def status(store,scan_id=None,*,summaries=False):
    with store.connection() as db:
        require(life.enabled(db),'upgrade-required')
        active=scan_checkpoint.identities(db) if scan_id is None else [scan_id]
        scanned={identifier: pending[0] for identifier in active if (pending:=_load_checkpoint(db,identifier)) is not None}
        scanned.update((identifier,state) for identifier,state in scan_history.scan_rows(db,scan_id,summaries=summaries) if identifier not in scanned)
        return {'ok':True,'scans':list(scanned.values())}


def completed_artifact(store,scan_id):
    """Validate persisted positive extraction without starting/extracting a scan."""
    require(isinstance(scan_id,str) and re.fullmatch('[a-f0-9]{64}',scan_id),'invalid-scan-id')
    with store.connection() as db:
        require(scan_checkpoint.generation(db,scan_id) is None, 'scan-artifact-not-completed',
                {'next_action':'Observe compatible resume options before rebuilding a candidate plan.'})
        row=db.execute('SELECT payload FROM scans WHERE id=?',(scan_id,)).fetchone();require(row is not None,'unknown-scan-artifact')
        state=scan_history.decode(db,scan_id,row[0]);require(state.get('id')==scan_id and state.get('extractor')==VERSION,'incompatible-scan-artifact-extractor',
            {'supported':VERSION,'next_action':'Preserve artifacts; review existing queue or explicitly migrate unsupported extraction. No automatic fresh scan.'})
        snap=state['snapshot'];discovery_source._validate_snapshot(snap)
        coverage=state['coverage'];require(set(coverage)<=set(snap['files']),'corrupt-scan-coverage')
        expected=(set(state['scope_paths'])&set(snap['files'])) if state.get('incremental') else set(snap['files'])
        require(set(coverage)==expected and all(e.get('hash')==snap['files'][p].get('hash') for p,e in coverage.items()),'corrupt-scan-coverage')
        remaining=sum(e['status']=='not-analyzed' for e in coverage.values())
        require(remaining==0 and state.get('work',{}).get('remaining_files',0)==0,'scan-artifact-not-completed',{'remaining':remaining,'next_action':'Observe compatible resume options; no automatic fresh scan.'})
        require(state.get('complete') or state.get('state')=='COMPLETED_WITH_GAPS' or any(e['status']=='blocked' or e.get('processing_status')=='partial' for e in coverage.values()),'scan-artifact-terminal-state-unknown')
        for observation in state['observations']:
            for location in observation.get('occurrences',[observation]):
                p=location['path'];require(p in snap['files'] and location['content_hash']==snap['files'][p]['hash'],'corrupt-scan-observation')
        queued={cid:loads(p) for cid,p in db.execute('SELECT id,payload FROM queue')}
        for cid in state['candidates']:
            require(cid in queued and (queued[cid].get('source') or {}).get('identity')==snap['identity'],'scan-candidate-binding-incompatible',{'candidate':cid})
        return {'scan_id':scan_id,'source_identity':snap['identity'],**({'primary_revision':snap['revision']} if snap.get('primary_ref') else {}),'state':state.get('state','COMPLETED' if state['complete'] else 'COMPLETED_WITH_GAPS'),
                'coverage_complete':state['complete'],'coverage':state.get('counters'),'extraction_reused':True,'fresh_scan_started':False}
