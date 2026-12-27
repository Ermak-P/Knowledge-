"""Validate source/checkpoint compatibility and plan bounded gap recovery."""
from copy import deepcopy
from pathlib import Path

from . import lifecycle as life, source_reader
from . import discovery_cache as file_cache
from .discovery_source import VERSION
from .persistence_identity import LEGACY, POLICY
from .util import require

RESUME_CONTRACT = 'lexical-scan-v1'


def validate_resume(state, snap, scan_id, branch, chosen, incremental, automatic,
                    verify_resume, persisted, base, head):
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
        require(state.get('git_branch') == branch, 'stale-scan-git-branch')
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
    require(state.get('git_branch', branch) == branch, 'stale-scan-restart-required')


def recover_state(prior, scan_id, snap, chosen, incremental, branch, observations):
    old = prior['snapshot']
    hint = {'scan_id': prior['id'], 'next_action': 'Restore the expected source and policy or explicitly start a fresh scan.'}
    require(prior.get('state') == 'COMPLETED_WITH_GAPS' and prior.get('source_verified'),
            'scan-recovery-requires-verified-gaps', hint)
    require(prior.get('resume_contract', 'lexical-scan-v1') == RESUME_CONTRACT and
            prior.get('identity_policy') == POLICY and prior['extractor'] == VERSION,
            'incompatible-scan-recovery-extractor', hint)
    additions = snap['files'].keys() - old['files'].keys()
    require(bool(prior.get('incremental')) == incremental and old['delta'] == snap['delta']
            and old['revision'] == snap['revision'] and prior.get('git_branch') == branch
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
    observations.update(by_file)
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

