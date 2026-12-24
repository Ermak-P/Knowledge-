"""Bounded live MCP navigation observations, isolated from compiler evidence.

The MCP server does not attest its compilation or Git revision. Captured file
hashes identify bytes in the local checkout only. Never replay these as proof.
"""
from contextlib import closing
import hashlib
from pathlib import Path
import sqlite3
from .access import require_maintainer
from .coordination import gate
from .discovery_source import git
from .lifecycle import now
from .project import safe_path
from .semantic_index import index_path, text
from .util import canonical_json, digest, require


def _proof(root, item):
    raw = item.get('path')
    require(text(raw, 512) and '\\' not in raw, 'invalid-navigation-path')
    path = Path(raw)
    require(not path.is_absolute() and not path.drive and
            all(not p.startswith('.') and p.lower() not in ('bin', 'obj') for p in path.parts)
            and path.as_posix() == raw and path.suffix.lower() == '.cs', 'invalid-navigation-path')
    source = safe_path(root / path)
    require(source.is_file() and source.stat().st_size <= 2*1024*1024, 'navigation-source-unavailable')
    data = source.read_bytes()
    require(len(data) <= 2*1024*1024 and item.get('content_hash') ==
            'sha256:' + hashlib.sha256(data).hexdigest(), 'navigation-source-changed')
    line = item.get('line')
    require(type(line) is int and 1 <= line <= len(data.replace(b'\r\n', b'\n').replace(b'\r', b'\n').split(b'\n')),
            'invalid-navigation-line')
    require(text(item.get('name'), 512), 'invalid-navigation-name')
    if 'column' in item:
        require(type(item['column']) is int and 1 <= item['column'] <= 100000, 'invalid-navigation-column')


def capture(store, request):
    require_maintainer()
    require(store.path.is_file() and isinstance(request, dict) and set(request) == {'query', 'hints'}
            and text(request['query'], 512) and isinstance(request['hints'], list)
            and 1 <= len(request['hints']) <= 20, 'invalid-navigation-request')
    hints = request['hints']
    root = store.project.root
    with gate(root):
        revision = git(root, 'rev-parse', 'HEAD', required=True)
        # Verify the same source evidence independently of the Node bridge.
        for item in hints:
            require(isinstance(item, dict) and item.get('provider') in ('serena', 'roslyn')
                    and item.get('kind') in ('symbol', 'reference', 'implementation'), 'invalid-navigation-hint')
            expected = {'provider','kind','name','path','line','content_hash','location_role'}
            require(item.get('location_role') == ('reference-site' if item['kind']=='reference' and item['provider']=='roslyn'
                    else 'referencing-symbol' if item['kind']=='reference' else 'declaration'), 'invalid-navigation-location-role')
            if 'column' in item: expected.add('column')
            if item['kind'] != 'symbol':
                expected.add('anchor')
                anchor = item.get('anchor')
                require(isinstance(anchor, dict) and set(anchor)-{'column'} == {'name','path','line','content_hash'},
                        'invalid-navigation-anchor')
                _proof(root, anchor)
                require(any({k: row.get(k) for k in anchor} == anchor and row.get('provider') == item['provider']
                            and row.get('kind') == 'symbol' for row in hints if isinstance(row, dict)),
                        'unbound-navigation-reference')
            require(set(item) == expected, 'invalid-navigation-fields')
            _proof(root, item)
        require(git(root, 'rev-parse', 'HEAD', required=True) == revision, 'navigation-head-changed')
        captured = {'query': request['query'], 'hints': hints, 'checkout_head_at_capture': revision,
                    'project_identity': store.project.identity, 'authority': 'live-mcp-navigation-only',
                    'provider_revision_verified': False, 'configuration_verified': False}
        identifier = digest(captured)
        path = index_path(store)
        safe_path(path.parent).mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path, timeout=.15)) as db, db:
            db.execute('''CREATE TABLE IF NOT EXISTS semantic_navigation_observations(
                       id TEXT PRIMARY KEY, created TEXT NOT NULL, payload TEXT NOT NULL)''')
            db.execute('INSERT OR REPLACE INTO semantic_navigation_observations VALUES (?,?,?)',
                       (identifier, now(), canonical_json(captured)))
            db.execute('DELETE FROM semantic_navigation_observations WHERE id IN (SELECT id FROM '
                       'semantic_navigation_observations ORDER BY created DESC,id LIMIT -1 OFFSET 128)')
        return {'ok': True, 'state': 'COMPLETED', 'capture': {'id': identifier, 'checkout_head_at_capture': revision}}
