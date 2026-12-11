"""Local process access policy. RPC arguments never select the operating mode."""
from contextlib import contextmanager
from contextvars import ContextVar
from .util import require

_readonly = ContextVar('knowledge_readonly', default=False)


def readonly():
    return _readonly.get()


def require_maintainer():
    require(not readonly(), 'knowledge-readonly',
            {'mode': 'readonly', 'next_action': 'Use an explicitly authorized maintainer process.'})


@contextmanager
def consumer_scope(enabled=True):
    token = _readonly.set(enabled or _readonly.get())
    try:
        yield
    finally:
        _readonly.reset(token)


def verify_readable_database(path):
    # In WAL mode a read-only connection can still create sidecars or update
    # shared-memory marks. The default rollback-journal store has no such writes.
    with path.open('rb') as stream:
        header = stream.read(20)
    require(header[18:20] != b'\x02\x02', 'readonly-wal-database',
            {'next_action': 'Ask the maintainer for a checkpointed rollback-journal database or a read-only snapshot.'})
