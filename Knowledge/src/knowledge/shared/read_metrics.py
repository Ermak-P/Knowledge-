"""Opt-in per-request timings; no source, query, paths or identities."""
from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps
from time import perf_counter

active=ContextVar('knowledge_read_metrics',default=None)


@contextmanager
def span(name):
    values=active.get()
    if values is None:
        yield
        return
    start=perf_counter()
    try:yield
    finally:
        row=values.setdefault(name,{'ms':0,'calls':0})
        row['ms']+=round((perf_counter()-start)*1000,3)
        row['calls']+=1


def measured(name):
    def decorate(fn):
        @wraps(fn)
        def call(*args,**kwargs):
            with span(name):return fn(*args,**kwargs)
        return call
    return decorate


class TimedCursor:
    """Opt-in ODBC execute timings; exclude result iteration, not SQL CPU."""
    def __init__(self, cursor):
        self.cursor = cursor

    def execute(self, *args, **kwargs):
        with span('sql_execute'):
            self.cursor.execute(*args, **kwargs)
        return self

    def __iter__(self):
        return iter(self.cursor)

    def __getattr__(self, name):
        return getattr(self.cursor, name)
