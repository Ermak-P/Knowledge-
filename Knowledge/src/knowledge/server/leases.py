"""Fenced background leases with bounded periodic renewal.

No background task retains an SQL transaction during Git/analyzer execution.
A lost lease owner may finish its computation but can never publish.
"""
from contextlib import contextmanager
from threading import Event,Thread
import logging
from knowledge.shared.util import require


@contextmanager
def heartbeat(db,pid,identifier,lease,*,interval=60):
    stopped=Event();lost=Event()
    def renew():
        while not stopped.wait(interval):
            try:
                with db.transaction() as c:
                    c.execute('SELECT id FROM kn.projects WITH (XLOCK,HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
                    row=c.execute("SELECT id FROM kn.jobs WHERE project_id=? AND id=? AND lease_id=? AND state='running' AND lease_until>SYSUTCDATETIME()",pid,identifier,lease).fetchone()
                    if not row:lost.set();return
                    c.execute('UPDATE kn.jobs SET lease_until=DATEADD(minute,20,SYSUTCDATETIME()) WHERE project_id=? AND id=?',pid,identifier)
            except Exception as exc:
                # A transient SQL failure does not invalidate a still-valid
                # lease; the final fenced commit checks its expiry exactly.
                logging.warning('Knowledge lease renewal failed (%s)',type(exc).__name__)
    thread=Thread(target=renew,name='knowledge-lease-renewal',daemon=True);thread.start()
    try:
        yield
        require(not lost.is_set(),'source-lease-expired')
    finally:
        stopped.set();thread.join()
