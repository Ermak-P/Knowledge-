"""Validate the durable import journal inside one Store-owned transaction.

The validator has no write or transaction authority. Full validation includes
pending proposals and history; the canonical projection validates only rows
that can own committed records. Migration may use bounded SQL-backed lookups
instead of retaining every historical payload in memory.
"""
from copy import deepcopy
from functools import lru_cache

from . import lifecycle as life, plan_receipts
from .sqlite_snapshot import view
from .util import canonical_json, digest, fingerprint, loads, require

from .record_schema import GROUPS
PLAN_FIELDS = {'version', 'project', 'base', 'candidates', 'included', 'skipped', 'blocked'}


class QueueLookup(dict):
    """Streaming migration keeps only owned queue IDs in memory."""
    def __init__(self, db, rows):
        super().__init__(rows)
        self.db = db

    def get(self, cid, default=None):
        row = super().get(cid)
        if row is None:
            return default
        raw = self.db.execute('SELECT payload FROM queue WHERE id=?', (cid,)).fetchone()[0]
        return row[0], loads(raw), row[2]


class RevisionLookup(dict):
    """A membership index with lazy access to checked historical revisions."""
    def __init__(self, db, rows):
        super().__init__(rows)
        self.db = db

    def __getitem__(self, key):
        super().__getitem__(key)
        raw = self.db.execute('SELECT payload FROM revisions WHERE id=? AND revision=?', key).fetchone()[0]
        return loads(raw)

    def get(self, key, default=None):
        return self[key] if key in self else default


class ControlValidator:
    def __init__(self, store, db, normalize_candidate, *, canonical_only=False, streaming=False):
        self.store = store
        self.db = db
        self.normalize_candidate = normalize_candidate
        self.canonical_only = canonical_only
        self.streaming = streaming
        self.checked = {}
        self.native_checked = set()

    def validated_candidate(self, item, raw=None):
        # A byte-identical payload in the same SQL snapshot can reuse its
        # validation result. Streaming deliberately retains no payload cache.
        if self.streaming:
            normalized = self.normalize_candidate(item, historical=True)
            hashed = digest(normalized)
            return hashed, normalized, hashed
        key = raw if raw is not None and raw in self.checked else canonical_json(item)
        if key not in self.checked:
            normalized = self.normalize_candidate(item, historical=True)
            self.checked[key] = (normalized, digest(normalized))
        return key, *self.checked[key]

    def validate_native(self, item, key):
        from .confluence import validate_candidate
        if self.streaming:
            validate_candidate(self.db, item, fresh=False)
        elif key not in self.native_checked:
            validate_candidate(self.db, item, fresh=False)
            self.native_checked.add(key)

    def legacy_identities(self):
        row = self.db.execute("SELECT value FROM metadata WHERE key='migration'").fetchone()
        identities = {}
        if row:
            manifest = loads(row[0])
            require(isinstance(manifest, dict) and isinstance(manifest.get('legacy_queue'), list),
                    'corrupt-migration-manifest')
            for item in manifest['legacy_queue']:
                require(isinstance(item, dict) and isinstance(item.get('id'), str) and 'payload' in item,
                        'corrupt-migration-manifest')
                identities[item['id']] = self.validated_candidate(item['payload'])[2]
        return identities

    @staticmethod
    def valid_identity(legacy_ids, cid, hashed):
        return cid == hashed or legacy_ids.get(cid) == hashed

    def validate_plan(self, pid, payload, state, legacy_ids):
        plan = loads(payload)
        require(isinstance(plan, dict) and set(plan) ==
                (PLAN_FIELDS | {'resolved', 'deduplication'} if plan.get('version') == 2 else PLAN_FIELDS),
                'corrupt-plan')
        require(fingerprint(plan) == pid and state in ('PREPARED', 'COMMITTED', 'ACKNOWLEDGED') and
                plan['version'] in (1, 2) and plan['project'] == self.store.project.identity and
                isinstance(plan['base'], str) and isinstance(plan['candidates'], dict) and
                all(isinstance(plan[k], list) for k in ('included', 'skipped', 'blocked')), 'corrupt-plan')
        for cid, item in plan['candidates'].items():
            key, _, hashed = self.validated_candidate(item)
            require(self.valid_identity(legacy_ids, cid, hashed), 'corrupt-plan-candidate')
            self.validate_native(item, key)
        if plan['version'] == 2:
            require(set(plan['resolved']) == set(plan['candidates']), 'corrupt-resolved-candidates')
            for value in plan['resolved'].values():
                if value is not None:
                    self.validated_candidate(value)
        require(plan['included'] == (list(plan['candidates']) if not plan['blocked'] else []),
                'corrupt-plan-inclusion')
        return plan

    def read_plans(self, legacy_ids):
        plans, included = {}, {}
        sql = 'SELECT id,payload,status FROM plans'
        if self.canonical_only:
            sql += " WHERE status!='PREPARED'"
        for pid, payload, state in self.db.execute(sql):
            plan = self.validate_plan(pid, payload, state, legacy_ids)
            plans[pid] = (None if self.streaming else plan, state)
            included[pid] = set(plan['included'])

        @lru_cache(maxsize=1)
        def plan_payload(pid):
            if self.streaming:
                return loads(self.db.execute('SELECT payload FROM plans WHERE id=?', (pid,)).fetchone()[0])
            return plans[pid][0]

        return plans, included, plan_payload

    def queue_rows(self, included):
        sql = 'SELECT id,payload,status,binding FROM queue'
        if not self.canonical_only:
            yield from self.db.execute(sql)
            return
        # Check all imported rows, invalid extra bindings, and pending rows
        # owned by a COMMITTED plan before acknowledgment.
        yield from self.db.execute(sql + " WHERE status='imported' OR binding IS NOT NULL")
        owned = sorted(set().union(*included.values()))
        for offset in range(0, len(owned), 500):
            ids = owned[offset:offset+500]
            placeholders = ','.join('?' for _ in ids)
            yield from self.db.execute(
                sql + " WHERE status!='imported' AND binding IS NULL AND id IN (" + placeholders + ')', ids)

    def read_queue(self, legacy_ids, plans, included, plan_payload):
        owned_ids = set().union(*included.values()) if self.streaming else None
        queue, queued = [], {}
        for cid, payload, status, binding in self.queue_rows(included):
            raw = loads(payload)
            key, item, hashed = self.validated_candidate(raw, payload)
            if not self.canonical_only and not self.streaming:
                item = deepcopy(item)
            self.validate_native(item, key if item == raw else canonical_json(item))
            require(self.valid_identity(legacy_ids, cid, hashed) and
                    status in ('pending', 'imported', 'rejected', 'deferred'), 'corrupt-queue')
            require((status == 'imported') == (binding is not None), 'corrupt-queue-binding')
            if binding:
                bound = plans.get(binding)
                require(bound is not None and bound[1] in ('COMMITTED', 'ACKNOWLEDGED') and
                        cid in included[binding] and plan_payload(binding)['candidates'][cid] == item,
                        'corrupt-queue-binding')
            if not self.canonical_only and not self.streaming:
                queue.append((cid, status, payload, item))
            if not self.streaming:
                queued[cid] = (status, raw, binding)
            elif cid in owned_ids:
                queued[cid] = (status, None, binding)
        return queue, QueueLookup(self.db, queued) if self.streaming else queued

    def validate_pending_metadata(self, queued):
        from .discovery_reconciliation import validate_capture_receipts, candidate_refreshes
        if self.streaming:
            from .discovery_reconciliation import validate_capture_receipt
            for key, payload in self.db.execute("SELECT key,value FROM metadata WHERE key LIKE 'capture-observation-v1:%'"):
                validate_capture_receipt(key, loads(payload))
            candidate_refreshes(self.db, streaming=True)
        else:
            view(self.db, 'capture-receipts', lambda: validate_capture_receipts(self.db))
            candidate_refreshes(self.db, {cid: row[1] for cid, row in queued.items()})
        from .providers import semantic_bindings
        semantic_bindings(self.db)

    def read_revisions(self):
        revisions, states = {}, {}
        for identifier, number, payload in self.db.execute('SELECT id,revision,payload FROM revisions ORDER BY id,revision'):
            row = loads(payload)
            prior = states.get(identifier)
            require(isinstance(row, dict) and row.get('id') == identifier and row.get('revision') == number
                    and type(number) is int and number == (prior['revision'] + 1 if prior else 1)
                    and row.get('kind') in GROUPS and (prior is None or prior['kind'] == row['kind'])
                    and isinstance(row.get('record'), dict) and row['record'].get('id') == identifier
                    and row.get('lifecycle') in ('active', 'retired', 'superseded')
                    and isinstance(row.get('reason'), str) and bool(row['reason'].strip())
                    and (row.get('source') is None or isinstance(row['source'], dict))
                    and isinstance(row.get('plan'), str), 'corrupt-revision-history')
            revisions[identifier, number] = None if self.streaming else row
            states[identifier] = row
        if self.streaming:
            revisions = RevisionLookup(self.db, revisions)
        view(self.db, 'latest-revisions', lambda: states)
        rows = view(self.db, 'canonical-rows', lambda: [
            (i, k, loads(p)) for i, k, p in self.db.execute('SELECT id,kind,payload FROM records ORDER BY id')])
        require(set(states) == {r[0] for r in rows}, 'revision-identity-mismatch')
        for identifier, kind, payload in rows:
            require(states[identifier]['record'] == payload and states[identifier]['kind'] == kind,
                    'canonical-revision-mismatch')
        return revisions

    def validate_receipts(self, archive, plans, plan_payload, queued, revisions):
        db = self.db
        receipts = ({pid: None for pid, in db.execute('SELECT plan FROM receipts')}
                    if self.streaming else dict(db.execute('SELECT plan,payload FROM receipts')))
        require(set(receipts) == {pid for pid, (_, state) in plans.items() if state != 'PREPARED'},
                'receipt-plan-mismatch')
        self.store._records(db, copy=False)
        unowned = set(revisions)
        if archive is not None:
            for payload, in db.execute("SELECT payload FROM identity_archive WHERE source_table='revisions'"):
                identifier, number, raw = loads(payload)
                key = (identifier, number)
                require(revisions.get(key) == loads(raw), 'identity-archived-revision-mismatch')
                unowned.discard(key)
        for pid, payload in (db.execute('SELECT plan,payload FROM receipts') if self.streaming else receipts.items()):
            plan = plan_payload(pid)
            require(plan_receipts.matches(pid, payload, plan), 'receipt-plan-mismatch')
            self.store._verify_committed(pid, plan, plans[pid][1], queued, revisions, unowned)
        for key in unowned:
            row = revisions[key]
            require(key[1] == 1 and row['plan'] == 'upgrade' and row['lifecycle'] == 'active'
                    and row.get('successor') is None and row['source'] is None
                    and row['reason'] in ('preserved historical payload; verification time unknown',
                                          'preserved P0 payload; verification time unknown'),
                    'unowned-historical-revision')
        if not self.streaming:
            view(db, 'historical-revisions', lambda: revisions)
            view(db, 'receipt-plans', lambda: [(pid, plans[pid][0]) for pid in sorted(receipts)])

    def validate(self):
        archive = self.store._check_aux_control(self.db)
        legacy_ids = self.legacy_identities()
        plans, included, plan_payload = self.read_plans(legacy_ids)
        queue, queued = self.read_queue(legacy_ids, plans, included, plan_payload)
        if not self.canonical_only:
            for payload, in self.db.execute('SELECT payload FROM history'):
                require(isinstance(loads(payload), dict), 'corrupt-history')
        if life.enabled(self.db):
            if not self.canonical_only:
                self.validate_pending_metadata(queued)
            revisions = self.read_revisions()
            self.validate_receipts(archive, plans, plan_payload, queued, revisions)
        if not self.canonical_only:
            if not self.streaming:
                view(self.db, 'validated-queue', lambda: queue)
            from .confluence_sync import validate_relations
            rows = ((cid, status, raw, loads(raw)) for cid, raw, status, _ in self.queue_rows(included))
            validate_relations(self.db, rows if self.streaming else queue)
        return queue


def verify_committed(pid, plan, state, queued, revisions, unowned):
    expected=('pending',None) if state=='COMMITTED' else ('imported',pid)
    for cid in plan['included']:
        row=queued.get(cid)
        require(row is not None and row[1]==plan['candidates'][cid] and
                (row[0],row[2])==expected, 'acknowledgment-ownership-mismatch')
        effective=plan.get('resolved',plan['candidates'])[cid]
        if effective is None:continue
        if effective['version']==1:
            for kind,records in effective['records'].items():
                for record in records:
                    versions=(revisions[key] for key in revisions if key[0]==record['id'])
                    require(any(v['record']==record and v['kind']==kind for v in versions),'historical-receipt-payload-mismatch')
            continue
        for op in effective['operations']:
            key=(op['id'],op['expected']+1)
            owned=revisions.get(key)
            require(owned is not None,'missing-committed-revision')
            previous=revisions.get((op['id'],op['expected']))
            require((op['action']=='add' and op['expected']==0) or
                    (op['action']!='add' and previous is not None and previous['lifecycle']==
                     ('retired' if op['action']=='reactivate' else 'active')),'historical-revision-ownership-mismatch')
            record,lifecycle,successor=life.resulting_record(op,previous['record'] if previous else None)
            require(key in unowned and owned['plan']==pid and owned['lifecycle']==lifecycle
                    and owned.get('successor')==successor and owned['reason']==effective['reason']
                    and owned.get('source')==effective['source'],'historical-revision-ownership-mismatch')
            require(owned['record']==record and owned['kind']==op['kind'],'historical-receipt-payload-mismatch')
            unowned.remove(key)
