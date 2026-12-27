"""Compare two source versions on the same synthetic SQLite fixture.

Usage: python tests/compare_context_contract.py /path/to/old/Knowledge/src
No Git checkout, real project data, or model provider is used.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def fixture_command(action, root):
    from fixtures import fixture, git, initialized, approve, addition
    from knowledge.core import discovery
    from knowledge.core.store import Store
    from knowledge.core.util import canonical_json, KnowledgeError

    if action == 'seed':
        fixture(root)
        store = initialized(root)
        ref = 'refs/remotes/origin/develop'
        git(root, 'update-ref', ref, 'HEAD')
        git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', ref)
        discovery.automatic_scan(store)
        approve(store)
        for i in range(4):
            store.submit(addition(f'extra.{i}', f'Synthetic Independent fact {i % 2}.'))
        return

    store = Store(root)
    contexts = []
    for query in ('Independent', 'ExternalManagement', 'unrelated', 'Api Program'):
        for primary in (False, True):
            for budget in (256, 512, 2048, 16000):
                for count in (1, 10):
                    for unconfirmed in (False, True):
                        try:
                            result = store.context(query, budget, count, unconfirmed, primary=primary)
                        except KnowledgeError as error:
                            result = {'error': error.code, 'details': error.details}
                        contexts.append(result)
    with store.connection() as db:
        events = []
        plan = store._preview(db, progress=lambda phase, **kw: events.append([phase, kw]))
    print(canonical_json({'contexts': contexts, 'preview': plan, 'progress': events}))


def compare(baseline, current):
    script = Path(__file__).resolve()

    def run(source, action, root):
        env = dict(os.environ, PYTHONPATH=os.pathsep.join((str(source), str(script.parent))),
                   PYTHONDONTWRITEBYTECODE='1')
        return subprocess.check_output([sys.executable, str(script), '--worker', action, str(root)], env=env)

    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        run(baseline, 'seed', root)
        old = json.loads(run(baseline, 'read', root))
        new = json.loads(run(current, 'read', root))
    differences = [i for i, (x, y) in enumerate(zip(old['contexts'], new['contexts'])) if x != y]
    print(json.dumps({'contexts': len(old['contexts']), 'different_contexts': differences,
                      'preview_equal': old['preview'] == new['preview'],
                      'progress_equal': old['progress'] == new['progress']}, indent=2))
    if old != new:
        raise SystemExit('Context or plan contract changed')


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--worker':
        fixture_command(sys.argv[2], Path(sys.argv[3]))
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument('baseline', type=Path)
        parser.add_argument('--current', type=Path, default=Path(__file__).resolve().parents[1] / 'src')
        args = parser.parse_args()
        compare(args.baseline.resolve(), args.current.resolve())
