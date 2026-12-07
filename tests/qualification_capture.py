"""Explicit observation baseline for installed-product qualification only.

Never called by production Harness. A full scan remains an explicit operator
decision. Preserve candidate/evidence verification and the required capture gate.
"""
import json
from knowledge import discovery, discovery_cache
from knowledge.store import Store
from knowledge.util import digest


def initialize_observations(root, evidence):
    store = Store(root)
    session = discovery.ScanSession(store)
    result = session.scan(max_files=1000)
    while not result['processing_complete']:
        result = session.scan(scan_id=result['id'], max_files=1000)
    assert result['source_verified'], result.get('coverage')
    snapshot = discovery.inventory(store.project.root)
    paths = {p for p in snapshot['files'] if discovery_cache.code_file(p)}
    context = discovery_cache.configuration(snapshot)
    with store.connection() as db:
        cached = discovery_cache.compatible(db, store.project.identity, snapshot, paths, context, lambda: None)
    assert not paths - cached.keys(), {'missing': sorted(paths - cached.keys())}
    assert not store.export()['records']['claims']
    evidence.write_text(json.dumps(dict(scan=result['id'], source=snapshot['identity'],
        verified_files=len(cached), candidates=len(result['candidates'])), indent=2)+'\n', encoding='utf-8')


def assert_delivered(root, report, changed_path):
    from harness.runtime import Journal
    run = report['run']
    assert run['execution'] == 'passed' and run['capture']['state'] == 'delivered', run['capture']
    items = Journal(root).outbox(run['id'])
    submitted = [item for item in items.values() if item['state'] == 'delivered']
    assert submitted, 'The baseline queue alone is not proof of capture'
    store = Store(root)
    for item in submitted:
        assert item['receipt']['candidate'] == digest(item['decision']['payload']), item
    # Require a real receipt grounded in the changed source, not just a
    # pre-existing baseline candidate for an unrelated file.
    receipts = discovery.capture_observation_receipts(store)['receipts']
    delivered = {item['receipt']['candidate'] for item in submitted}
    assert any(r['candidate'] in delivered and any(
        location['path'] == changed_path
        for location in r['observation'].get('occurrences', [r['observation']]))
        for r in receipts), {'changed_path': changed_path, 'delivered': sorted(delivered)}
