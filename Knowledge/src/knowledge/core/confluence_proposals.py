"""Translate reviewed Confluence findings into ordinary candidate batches.

The caller owns the source-bound transaction and pending-candidate selection.
This module constructs a projection, never approves or applies a plan.
"""
from copy import deepcopy
from . import confluence as cf, lifecycle as life
from .util import canonical_json, digest, require


def role_of(claim, evidence):
    method = claim['provenance']['method']
    if method.startswith('confluence-documentation-v1:'):
        return method.split(':', 1)[1]
    if claim['type'] == 'business_rule':
        return 'requirement'
    if claim['type'] == 'architecture':
        return 'architecture'
    if any(not cf.is_binding(e.get('source')) for e in evidence):
        return 'implementation'
    return 'documentation'


def evidence_id(claim, source, quote, role):
    return 'cf.evidence.' + digest([claim, source['identity'], source['snapshot'], quote, role])[:48]


class ProposalBuilder:
    def __init__(self, store, db, source):
        self.project = store.project.identity
        self.source = source
        self.data = cf.verify_binding(db, source)
        records = store._records(db)
        self.states = life.latest(db)
        self.canonical = {c['id']: c for c in records['claims']}
        self.proofs = {e['id']: e for e in records['evidence']}
        self.known = dict(self.canonical)
        self.canonical_evidence = set(self.proofs)
        self.by_statement = {}
        self.touched = {}
        self.evidence_ops = {}
        self.new_count = self.enriched = self.duplicates = 0

    def role(self, claim):
        return role_of(claim, [self.proofs[i] for i in claim['evidence'] if i in self.proofs])

    def validate_revalidation(self, review):
        require(isinstance(review, dict) and set(review) == {'evidence', 'expected', 'verdict', 'quote', 'reason'},
                'invalid-confluence-revalidation')
        old = self.proofs.get(review['evidence'])
        state = self.states.get(review['evidence'])
        require(old is not None and state and state['lifecycle'] == 'active' and
                state['revision'] == review['expected'] and type(review['expected']) is int,
                'stale-confluence-evidence-revalidation')
        require(cf.is_binding(old['source']) and old['source']['identity'] == self.source['identity']
                and old['status'] == 'active', 'confluence-revalidation-wrong-source')
        require(review['verdict'] in ('retained', 'changed', 'removed', 'superseded')
                and isinstance(review['quote'], str) and 0 < len(review['quote']) <= 8192
                and review['quote'] in self.data['content']
                and isinstance(review['reason'], str) and 0 < len(review['reason']) <= 2000,
                'confluence-revalidation-needs-targeted-current-evidence')
        return old

    def register_revalidations(self, db, findings, reviews, coverage_checkpoint):
        normalized = []
        for review in reviews or []:
            old = self.validate_revalidation(review)
            normalized.append({**review, 'old_record_hash': digest(old)})
            if review['verdict'] == 'retained':
                for cid in old['substantiates']:
                    claim = self.canonical[cid]
                    findings.append(dict(statement=claim['statement'], type=claim['type'],
                                         role=role_of(claim, [self.proofs[i] for i in claim['evidence']]),
                                         quote=review['quote']))
        if not normalized:
            return None
        require(len({r['evidence'] for r in normalized}) == len(normalized), 'duplicate-confluence-evidence-revalidation')
        group = dict(identity=self.source['identity'], kind='evidence-revalidation', source=self.source,
                     coverage_checkpoint=coverage_checkpoint, reviews=sorted(normalized, key=lambda r: r['evidence']))
        token = digest(group)
        db.execute('INSERT OR IGNORE INTO confluence_events VALUES (?,?,?,?,?)',
                   (token, self.source['identity'], group['kind'], canonical_json(group), token))
        return token

    def include_pending(self, pending):
        for value in pending:
            for op in value.get('operations', []):
                if op['kind'] == 'claims' and op['payload'] and op['action'] == 'add':
                    self.known.setdefault(op['id'], op['payload'])
                if op['kind'] == 'evidence' and op['payload']:
                    self.proofs.setdefault(op['id'], op['payload'])
        for claim in self.known.values():
            if claim['id'] not in self.states or self.states[claim['id']]['lifecycle'] == 'active':
                self.by_statement.setdefault(claim['statement'], []).append(claim)

    def finding_fields(self, finding):
        require(isinstance(finding, dict) and {'statement', 'quote', 'role'} <= set(finding) <=
                {'statement', 'quote', 'role', 'type', 'conflicts_with', 'question'}, 'invalid-confluence-finding')
        statement, quote, role = finding['statement'], finding['quote'], finding['role']
        kind = finding.get('type', 'business_rule' if role == 'requirement' else
                           'architecture' if role in ('architecture', 'rationale') else 'technical_fact')
        require(isinstance(statement, str) and 0 < len(statement) <= 4096
                and isinstance(quote, str) and 0 < len(quote) <= 8192 and quote in self.data['content'],
                'confluence-finding-not-source-supported')
        require(role in cf.ROLES and kind in ('business_rule', 'architecture', 'technical_fact'),
                'invalid-confluence-finding-role')
        return statement, quote, role, kind

    def claim_for(self, statement, quote, role, kind):
        candidates = self.by_statement.get(statement, [])
        require(len(candidates) <= 1, 'confluence-ambiguous-existing-claim')
        if candidates:
            old = candidates[0]
            prior_role = self.role(old)
            require(old['type'] == kind and prior_role == role, 'confluence-claim-scope-conflict',
                    {'claim': old['id'], 'existing_role': prior_role, 'proposed_role': role,
                     'next_action': 'Clarify meaning/scope; do not merge requirements, historical statements and implemented behavior.'})
            return self.touched.setdefault(old['id'], deepcopy(old)), True
        cid = 'cf.claim.' + digest([self.project, statement, kind, role])[:40]
        inferred = role in ('implementation', 'historical', 'proposed') or statement.strip() != quote.strip()
        claim = dict(id=cid, statement=statement, type=kind, status='INFERRED' if inferred else 'CONFIRMED',
                     evidence=[], provenance={'actor': 'knowledge-confluence', 'method': 'confluence-documentation-v1:' + role},
                     last_verified=None if inferred else self.data['retrieved_at'][:10], depends_on=[], conflicts_with=[])
        self.touched[cid] = claim
        self.by_statement[statement] = [claim]
        self.new_count += 1
        return claim, False

    def attach_evidence(self, claim, quote, role, existing):
        data, source = self.data, self.source
        eid = evidence_id(claim['id'], source, quote, role)
        evidence = dict(id=eid, type='supporting' if role == 'implementation' else 'direct-authoritative',
                        status='active', source={**source, 'reference': data['url'], 'role': role},
                        location='normalized-text#offset=' + str(data['content'].index(quote)),
                        content_hash=data['content_hash'], description=quote, substantiates=[claim['id']],
                        captured_at=data['retrieved_at'],
                        provenance={'actor': 'knowledge-confluence', 'method': 'confluence-documentation-v1:' + role})
        if eid not in claim['evidence']:
            claim['evidence'].append(eid)
            self.enriched += int(existing)
        else:
            self.duplicates += 1
        if self.proofs.get(eid) != evidence:
            self.evidence_ops[eid] = life.op('update' if eid in self.canonical_evidence else 'add',
                                             'evidence', eid, self.states[eid]['revision'] if eid in self.states else 0,
                                             evidence)

    def attach_conflicts(self, claim, finding, role):
        conflicts = finding.get('conflicts_with', [])
        require(isinstance(conflicts, list) and all(isinstance(i, str) for i in conflicts), 'invalid-confluence-conflict-targets')
        if conflicts:
            claim.update(status='NEEDS_HUMAN_CONFIRMATION', last_verified=None)
        for target in conflicts:
            require(target in self.canonical and target != claim['id'] and self.states[target]['lifecycle'] == 'active',
                    'unknown-confluence-conflict-target')
            other = self.touched.setdefault(target, deepcopy(self.canonical[target]))
            require(self.role(other) == role, 'confluence-conflict-scope-needs-clarification',
                    {'claim': target, 'proposed_role': role})
            if target not in claim['conflicts_with']:
                claim['conflicts_with'].append(target)
            if claim['id'] not in other['conflicts_with']:
                other['conflicts_with'].append(claim['id'])

    def add_finding(self, finding):
        statement, quote, role, kind = self.finding_fields(finding)
        claim, existing = self.claim_for(statement, quote, role, kind)
        self.attach_evidence(claim, quote, role, existing)
        self.attach_conflicts(claim, finding, role)

    def supersede_reviewed_evidence(self, reviews):
        reviewed = {r['evidence']: r for r in reviews or []}
        for claim in self.canonical.values():
            affected = [self.proofs[i] for i in claim['evidence'] if cf.is_binding(self.proofs[i]['source'])
                        and self.proofs[i]['source']['identity'] == self.source['identity'] and i in reviewed
                        and reviewed[i]['verdict'] != 'retained' and self.proofs[i]['status'] == 'active']
            if not affected:
                continue
            updated = self.touched.setdefault(claim['id'], deepcopy(claim))
            removed = {e['id'] for e in affected}
            updated['evidence'] = [i for i in updated['evidence'] if i not in removed]
            for old in affected:
                status = 'retracted' if reviewed[old['id']]['verdict'] == 'removed' else 'superseded'
                self.evidence_ops[old['id']] = life.op('update', 'evidence', old['id'], self.states[old['id']]['revision'],
                                                       {**old, 'status': status})
            if not updated['evidence']:
                updated.update(status='NEEDS_HUMAN_CONFIRMATION', last_verified=None, evidence=list(claim['evidence']))

    def operations(self):
        claims = []
        for cid, claim in self.touched.items():
            if self.canonical.get(cid) == claim or (cid not in self.canonical and self.known.get(cid) == claim):
                continue
            claims.append(life.op('update' if cid in self.canonical else 'add', 'claims', cid,
                                  self.states[cid]['revision'] if cid in self.states else 0, claim))
        return list(self.evidence_ops.values()) + claims

    def batches(self, findings, review_token):
        ops = self.operations()
        source = self.source
        binding = {**source, 'revalidation': review_token} if review_token else source
        reason = 'Reviewed Confluence ' + source['identity'] + ' revision ' + str(source['revision'])
        # Split only the projection; the pending graph is applied atomically.
        batches = [life.batch(ops[i:i+1000], reason, binding) for i in range(0, len(ops), 1000)]
        questions = [f.get('question') or 'Clarify ' + f['role'] + ' contradiction against ' + ', '.join(f['conflicts_with'])
                     for f in findings if f.get('conflicts_with')]
        return batches, dict(new_claim_candidates=self.new_count, existing_claims_enriched=self.enriched,
                             duplicates_prevented=self.duplicates, operations=len(ops),
                             conflicts_detected=sum(len(f.get('conflicts_with', [])) for f in findings),
                             clarification_questions=questions)


def build_proposals(store, db, source, findings, complete, reviews, coverage_checkpoint, pending_records):
    builder = ProposalBuilder(store, db, source)
    findings = list(findings)
    token = builder.register_revalidations(db, findings, reviews, coverage_checkpoint)
    builder.include_pending(pending_records(db))
    for finding in findings:
        builder.add_finding(finding)
    if complete:
        builder.supersede_reviewed_evidence(reviews)
    return builder.batches(findings, token)
