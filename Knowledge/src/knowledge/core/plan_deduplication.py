"""Reconcile exact UTF-8 statements without changing the audit queue.

Comparison, aliasing and projection are separate phases. No case folding is
used for identity; normalization collisions are only reported. Incompatible
metadata, sources or trust block publication rather than discard provenance.
"""
from collections import ChainMap, defaultdict
from copy import deepcopy
from datetime import date
import unicodedata

from .util import canonical_json, digest

VERSION = 'exact-utf8-v1'
NATIVE_SOURCES = {'confluence', 'committed', 'working-tree-with-hashes', 'filesystem-no-history', 'primary-commit'}


def operations(item, copy=True):
    if item['version'] == 2:
        return deepcopy(item['operations']) if copy else item['operations']
    return [dict(action='add', kind=kind, id=r['id'], expected=0,
                 payload=deepcopy(r) if copy else r, successor=None)
            for kind, rows in item['records'].items() for r in rows]


def claim_metadata(claim, ignored=()):
    return {k: v for k, v in claim.items() if k not in ('id', 'evidence', 'last_verified', *ignored)}


def record_signature(record):
    return canonical_json({k: v for k, v in record.items() if k != 'id'})


def incompatible_dates(dates, native):
    if len(set(dates)) > 1 and not native:
        try:
            for value in dates:
                date.fromisoformat(value)
        except (ValueError, TypeError):
            return True
    return False


class StatementGroup:
    """One exact statement and its current/proposed identities.

    Decide compatibility first. The caller only mutates the projected
    operations once the entire group has passed that decision.
    """
    def __init__(self, index, statement, rows, old):
        self.index = index
        self.statement = statement
        self.rows = rows
        self.old = old
        self.ordered = sorted(rows, key=lambda row: (row[2]['id'], row[0], row[1]))
        self.leader = self.ordered[0]
        self.actions = {index.ops[cid][pos]['action'] for cid, pos, _ in rows}
        self.reference = old[0] if old else self.leader[2]
        self.roles, self.source_types, self.native = self.native_scope()
        if self.native and not old:
            rank = {'CONFIRMED': 0, 'INFERRED': 1, 'UNKNOWN': 2, 'NEEDS_HUMAN_CONFIRMATION': 3}
            self.reference = max((c for _, _, c in rows), key=lambda c: (rank[c['status']], c['id']))
        self.claim_ids = {c['id'] for _, _, c in rows}
        self.targets = {index.preferred[i] for i in self.claim_ids if i in index.preferred}
        self.leader_scope = index.scope(self.leader[0])
        self.target = self.choose_target()
        self.dates = [self.reference['last_verified']] + [c['last_verified'] for _, _, c in rows]
        self.bad_dates = incompatible_dates(self.dates, self.native)
        self.removed_native = set()
        self.additive_native = bool(self.native and len(old) == 1 and self.actions <= {'add', 'update'}
                                    and all(self.controlled_update(cid, pos, c) for cid, pos, c in rows))

    def native_scope(self):
        from .confluence import is_binding
        from .confluence_proposals import role_of
        index = self.index
        members = self.old + [c for _, _, c in self.rows]
        member_proofs = [(c, [index.all_proofs[i] for i in c['evidence'] if i in index.all_proofs]) for c in members]
        roles = {role_of(c, items) for c, items in member_proofs}
        source_types = {is_binding(p.get('source')) for _, items in member_proofs for p in items}
        source_kinds = {(index.pending[cid].get('source') or {}).get('kind') for cid, _, _ in self.rows}
        native = True in source_types and len(roles) == 1 and None not in source_kinds and source_kinds <= NATIVE_SOURCES
        return roles, source_types, native

    def choose_target(self):
        reference = self.reference
        if self.old:
            return reference['id']
        if len(self.targets) == 1:
            return next(iter(self.targets))
        project = self.index.project
        if self.native:
            role = next(iter(self.roles))
            expected = 'cf.claim.' + digest([project, self.statement, reference['type'], role])[:40]
            if expected in self.claim_ids:
                return expected
            if len(self.claim_ids) == 1:
                return reference['id']
            return 'dedup.' + digest(['native-fact-v1', project, self.statement, reference['type'], role])[:40]
        if len(self.claim_ids) == 1:
            return reference['id']
        return 'dedup.' + digest(['exact-statement-v1', project, claim_metadata(reference), self.leader_scope])[:40]

    def controlled_update(self, cid, pos, claim):
        from .confluence import is_binding
        index = self.index
        op = index.ops[cid][pos]
        reference = self.reference
        if op['action'] == 'add':
            return True
        if claim['id'] != reference['id'] or op['expected'] != index.revisions[reference['id']]['revision']:
            return False
        if claim_metadata(claim, ('status',)) != claim_metadata(reference, ('status',)):
            return False
        if claim['status'] not in (reference['status'], 'NEEDS_HUMAN_CONFIRMATION') or claim['last_verified'] not in (None, reference['last_verified']):
            return False
        removed = set(reference['evidence']) - set(claim['evidence'])
        source = index.pending[cid].get('source')
        for eid in removed:
            prior = index.proofs.get(eid)
            updated = index.candidate_proofs[cid].get(eid)
            if not (prior and updated and is_binding(source) and is_binding(prior['source'])
                    and prior['source']['identity'] == source['identity']
                    and updated['status'] in ('superseded', 'retracted')
                    and {**prior, 'status': updated['status']} == updated):
                return False
        self.removed_native.update(removed)
        return True

    def conflicts(self):
        index = self.index
        ignored = ('provenance', 'status') if self.native else ()
        comparison = claim_metadata(self.reference, ignored)
        producer = any(c['provenance'] == {'actor': 'deterministic-discovery', 'method': 'dotnet-lexical-v3'}
                       for _, _, c in self.rows)
        reasons = []
        if self.actions != {'add'} and not self.additive_native:
            reasons.append('explicit-update-or-reactivation-target')
        if len(self.old) > 1:
            reasons.append('multiple-canonical-identities')
        if any(claim_metadata(c, ignored) != comparison for _, _, c in self.rows):
            reasons.append('incompatible-claim-metadata-or-confidence')
        if self.bad_dates:
            reasons.append('incompatible-verification-dates')
        if not self.native and any(index.scope(cid) != self.leader_scope for cid, _, _ in self.rows):
            reasons.append('source-or-provider-scope-differs')
        if len(self.targets) > 1:
            reasons.append('producer-identities-disagree')
        if not self.native and not self.old and producer and (len(self.targets) != 1 or any(c['id'] not in index.preferred for _, _, c in self.rows)):
            reasons.append('missing-verified-producer-identity')
        if not (self.native and False in self.source_types):
            trusts = [index.trust(None, c) for c in self.old] + [index.trust(cid, c) for cid, _, c in self.rows]
            if any(value != trusts[0] for value in trusts[1:]):
                reasons.append('incompatible-evidence-trust')
        return reasons

    def report(self, reasons):
        classification = 'canonical-match' if self.old else 'within-plan' if len(self.rows) > 1 else 'identity-compatibility'
        return {
            'group': digest([VERSION, self.statement]), 'statement_hash': digest(self.statement),
            'preview': self.statement[:240], 'candidates': sorted({cid for cid, _, _ in self.rows}),
            'claims': sorted(self.claim_ids), 'canonical': [c['id'] for c in self.old],
            'classification': classification, 'target_identity': self.target,
            'evidence_references': sum(len(c['evidence']) for _, _, c in self.rows),
            'independent_native_sources': bool(self.native), 'actions': sorted(self.actions),
            'resolution': 'blocked' if reasons else 'reconciled', 'reason': ', '.join(reasons) if reasons else None,
        }

    def merge(self):
        index = self.index
        reference = self.reference
        evidence = list(reference['evidence']) if self.old else []
        for cid, pos, claim in self.ordered:
            index.aliases[claim['id']] = self.target
            evidence.extend(claim['evidence'])
            if self.old or (cid, pos) != self.leader[:2]:
                index.remove.add((cid, pos))
        unique = list(dict.fromkeys(evidence))
        index.duplicate_refs += len(evidence) - len(unique)
        merged = {**deepcopy(reference), 'id': self.target, 'evidence': unique}
        if self.additive_native:
            merged['evidence'] = [i for i in unique if i not in self.removed_native]
            if not merged['evidence'] or any(c['status'] == 'NEEDS_HUMAN_CONFIRMATION' for _, _, c in self.rows):
                merged.update(status='NEEDS_HUMAN_CONFIRMATION', last_verified=None)
            if not merged['evidence']:
                merged['evidence'] = list(reference['evidence'])
        if not self.old and not self.bad_dates and not self.native:
            merged['last_verified'] = min(self.dates) if all(d is not None for d in self.dates) else None
        cid, pos, _ = self.leader
        if self.old:
            if merged != reference:
                index.updates[cid].append(dict(action='update', kind='claims', id=reference['id'],
                                               expected=index.revisions[reference['id']]['revision'],
                                               payload=merged, successor=None))
        else:
            index.ensure_mutable()
            index.ops[cid][pos].update(payload=merged, id=self.target)


class Reconciliation:
    """Ephemeral index and copy-on-write projection for one plan."""
    def __init__(self, current, pending, revisions, bindings, preferred, project, progress):
        self.current, self.pending, self.revisions = current, pending, revisions
        self.bindings, self.preferred, self.project = bindings or {}, preferred or {}, project
        self.tick = progress or (lambda *args, **kwargs: None)
        self.ops = {cid: operations(item, False) for cid, item in pending.items()}
        self.copied = False
        self.total = sum(map(len, self.ops.values()))
        self.canonical = {r['id']: (kind, r) for kind, rows in current.items() for r in rows}
        self.groups, self.by_id, self.existing = defaultdict(list), defaultdict(list), defaultdict(list)
        self.report, self.aliases, self.ealiases = [], {}, {}
        self.remove, self.updates = set(), defaultdict(list)
        self.duplicate_refs = 0

    def index_claims(self):
        for claim in self.current['claims']:
            if self.revisions.get(claim['id'], {}).get('lifecycle', 'active') == 'active':
                self.existing[claim['statement']].append(claim)
        self.tick('indexing-exact-statements', total_operations=self.total)
        for cid, items in self.ops.items():
            for pos, op in enumerate(items):
                if op['action'] in ('add', 'update', 'reactivate') and op['kind'] == 'claims':
                    claim = op['payload']
                    row = (cid, pos, claim)
                    self.groups[claim['statement']].append(row)
                    self.by_id[claim['id']].append(row)
        self.proofs = {r['id']: r for r in self.current['evidence']}
        self.candidate_proofs = {cid: {o['id']: o['payload'] for o in items if o['kind'] == 'evidence' and o['payload']}
                                 for cid, items in self.ops.items()}
        self.all_proofs = {**self.proofs, **{i: p for rows in self.candidate_proofs.values() for i, p in rows.items()}}
        self.statement_keys = set(self.groups) | set(self.existing)
        sizes = [len(rows) for rows in self.groups.values() if len(rows) > 1]
        self.duplicate_groups, self.duplicate_claims = len(sizes), sum(sizes)

    def scope(self, cid):
        return {'source': self.pending[cid].get('source'), 'provider': self.bindings.get(cid)}

    def trust(self, cid, claim):
        rows = self.proofs if cid is None else ChainMap(self.candidate_proofs[cid], self.proofs)
        return {canonical_json({k: rows[i][k] for k in ('type', 'status', 'provenance')})
                for i in claim['evidence'] if i in rows}

    def ensure_mutable(self):
        # The fast path keeps the original queue envelopes without copying.
        if not self.copied:
            self.ops = deepcopy(self.ops)
            self.copied = True

    def needs_review(self, rows, old):
        if len(rows) != 1:
            return True
        cid, pos, claim = rows[0]
        if not old and self.preferred.get(claim['id'], claim['id']) == claim['id']:
            return False
        return not (len(old) == 1 and old[0]['id'] == claim['id'] and self.ops[cid][pos]['action'] != 'add')

    def reconcile_claims(self):
        self.tick('detecting-duplicate-groups', total_operations=self.total, duplicate_groups=self.duplicate_groups)
        self.tick('reconciling-claims')
        for statement, rows in sorted(self.groups.items()):
            old = self.existing.get(statement, [])
            if not self.needs_review(rows, old):
                continue
            group = StatementGroup(self, statement, rows, old)
            reasons = group.conflicts()
            self.report.append(group.report(reasons))
            if not reasons:
                group.merge()

    def report_identity_collisions(self):
        for identifier, rows in sorted(self.by_id.items()):
            texts = {c['statement'] for _, _, c in rows}
            old = self.canonical.get(identifier)
            if old and old[0] == 'claims' and any(self.ops[cid][pos]['action'] == 'add' for cid, pos, _ in rows):
                texts.add(old[1]['statement'])
            if len(texts) < 2:
                continue
            self.report.append({
                'group': digest(['identity-collision', identifier]), 'statement_hash': digest(sorted(texts)),
                'statement_hashes': sorted(digest(s) for s in texts), 'preview': sorted(texts)[0][:240],
                'claims': [identifier], 'candidates': sorted({cid for cid, _, _ in rows}),
                'canonical': [identifier] if old else [], 'classification': 'identity-collision',
                'actions': sorted({self.ops[cid][pos]['action'] for cid, pos, _ in rows}),
                'resolution': 'blocked', 'reason': 'one claim identity has different exact statements; explicit identity review required',
            })

    def report_normalization_collisions(self):
        legacy = defaultdict(set)
        for text in self.statement_keys:
            legacy[' '.join(unicodedata.normalize('NFKC', text).casefold().split())].add(text)
        for key, texts in sorted(legacy.items()):
            if len(texts) < 2:
                continue
            members = [row for text in sorted(texts) for row in self.groups.get(text, [])]
            self.report.append({
                'group': digest(['legacy-normalization', key]), 'statement_hash': digest(key),
                'statement_hashes': sorted(digest(text) for text in texts), 'preview': sorted(texts)[0][:240],
                'candidates': sorted({cid for cid, _, _ in members}), 'claims': sorted({c['id'] for _, _, c in members}),
                'canonical': sorted(c['id'] for text in texts for c in self.existing.get(text, [])),
                'classification': 'legacy-normalization-collision', 'resolution': 'kept-distinct', 'reason': None,
            })

    def proof_repeated(self):
        for kind in ('evidence', 'relationships'):
            current = {record_signature(record) for record in self.current[kind]}
            proposed = [record_signature(op['payload']) for items in self.ops.values() for op in items
                        if op['action'] == 'add' and op['kind'] == kind]
            if len(set(proposed)) != len(proposed) or not current.isdisjoint(proposed):
                return True
        return False

    def remap_claim_references(self):
        # Rewrite typed references only, not text or untyped metadata.
        for items in self.ops.values():
            for op in items:
                payload = op['payload']
                if not payload:
                    continue
                if op['kind'] == 'evidence':
                    payload['substantiates'] = list(dict.fromkeys(self.aliases.get(i, i) for i in payload['substantiates']))
                elif op['kind'] == 'claims':
                    for field in ('depends_on', 'conflicts_with'):
                        payload[field] = list(dict.fromkeys(self.aliases.get(i, i) for i in payload[field]))
                    unique = list(dict.fromkeys(payload['evidence']))
                    self.duplicate_refs += len(payload['evidence']) - len(unique)
                    payload['evidence'] = unique
                elif op['kind'] == 'relationships':
                    for field in ('from', 'to'):
                        payload[field] = self.aliases.get(payload[field], payload[field])

    def deduplicate_proofs(self, kind):
        by_signature = {record_signature(r): r['id'] for r in self.current[kind]}
        seen_ids = {r['id']: r for r in self.current[kind]}
        for cid, items in self.ops.items():
            for pos, op in enumerate(items):
                if op['action'] != 'add' or op['kind'] != kind:
                    continue
                payload = op['payload']
                identifier = payload['id']
                signature = record_signature(payload)
                if identifier in seen_ids and seen_ids[identifier] != payload:
                    continue  # validation blocks conflicting IDs
                if identifier in self.canonical and self.canonical[identifier] == (kind, payload):
                    self.remove.add((cid, pos))
                    continue
                if signature in by_signature:
                    if kind == 'evidence':
                        self.ealiases[identifier] = by_signature[signature]
                        self.duplicate_refs += 1
                    self.remove.add((cid, pos))
                else:
                    by_signature[signature] = identifier
                    seen_ids[identifier] = payload

    def projection(self):
        self.tick('reconciling-evidence', resolved_groups=sum(g['resolution'] == 'reconciled' for g in self.report))
        rewrite = bool(self.aliases or self.remove or self.updates or self.proof_repeated())
        if rewrite:
            self.ensure_mutable()
            self.remap_claim_references()
            for kind in ('evidence', 'relationships'):
                self.deduplicate_proofs(kind)
        resolved = {}
        for cid, item in self.pending.items():
            selected = self.ops[cid]
            if rewrite:
                selected = [op for pos, op in enumerate(selected) if (cid, pos) not in self.remove] + self.updates.get(cid, [])
                for op in selected:
                    if op['payload'] and op['kind'] == 'claims':
                        op['payload']['evidence'] = list(dict.fromkeys(self.ealiases.get(i, i) for i in op['payload']['evidence']))
                if not selected:
                    resolved[cid] = None
                    continue
            if item['version'] == 2:
                resolved[cid] = item if selected is item['operations'] or selected == item['operations'] else {**deepcopy(item), 'operations': selected}
            else:
                resolved[cid] = {'version': 2, 'operation': 'batch', 'operations': selected, 'source': None, 'reason': 'Historical candidate migration'}
        return resolved

    def diagnostics(self, resolved):
        blocked = [{'code': 'duplicate-statement' if g['actions'] != ['add'] else 'duplicate-conflict',
                    'details': {'group': g['group'], 'reason': g['reason']}}
                   for g in self.report if g['resolution'] == 'blocked']
        result_ops = [op for item in resolved.values() if item for op in operations(item, False)]
        counts = {
            'proposed_operations': self.total, 'unique_statements': len(self.statement_keys),
            'duplicate_groups': self.duplicate_groups, 'proposed_claim_operations': sum(map(len, self.groups.values())),
            'unique_claim_identities': len(self.by_id), 'exact_duplicate_statement_groups': self.duplicate_groups,
            'claims_in_duplicate_groups': self.duplicate_claims, 'redundant_claim_records': self.duplicate_claims - self.duplicate_groups,
            'legacy_normalization_collisions': sum(g['classification'] == 'legacy-normalization-collision' for g in self.report),
            'affected_claim_operations': self.duplicate_claims, 'canonical_matches': sum(bool(g['canonical']) for g in self.report),
            'identity_compatibility_groups': sum(g['classification'] == 'identity-compatibility' for g in self.report),
            'within_plan_groups': sum(g['classification'] == 'within-plan' for g in self.report),
            'duplicate_evidence_references': self.duplicate_refs,
            'reconciled_groups': sum(g['resolution'] == 'reconciled' for g in self.report), 'unresolved_groups': len(blocked),
            'resulting_adds': sum(op['action'] == 'add' for op in result_ops), 'evidence_updates': sum(map(len, self.updates.values())),
            'skipped_operations': self.total - len(result_ops),
            'resulting_claim_adds': sum(o['action'] == 'add' and o['kind'] == 'claims' for o in result_ops),
            'resulting_evidence_operations': sum(o['kind'] == 'evidence' for o in result_ops),
            'evidence_references_remapped': sum(len(c['evidence']) for rows in self.groups.values() for _, _, c in rows
                                                 if self.aliases.get(c['id'], c['id']) != c['id']),
        }
        self.report.sort(key=lambda g: (g['resolution'] != 'blocked', g['classification'], g['group']))
        return {
            'version': VERSION, 'counts': counts, 'groups': self.report,
            'claim_aliases': {k: v for k, v in sorted(self.aliases.items()) if k != v},
            'evidence_aliases': {k: v for k, v in sorted(self.ealiases.items()) if k != v},
        }, blocked


def reconcile(current, pending, revisions, bindings=None, preferred=None, project=None, progress=None):
    reconciliation = Reconciliation(current, pending, revisions, bindings, preferred, project, progress)
    reconciliation.index_claims()
    reconciliation.reconcile_claims()
    reconciliation.report_identity_collisions()
    reconciliation.report_normalization_collisions()
    resolved = reconciliation.projection()
    diagnostic, blocked = reconciliation.diagnostics(resolved)
    return resolved, diagnostic, blocked
