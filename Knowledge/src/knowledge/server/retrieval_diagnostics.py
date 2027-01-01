"""Opt-in retrieval observations, not proof of answer completeness.

The public diagnostic contains only bounded stage counters. Candidate payloads
are available exclusively through an in-process benchmark context, never RPC.
"""
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
from collections import Counter
from knowledge.shared.util import canonical_json

active = ContextVar('knowledge_retrieval_trace', default=None)


class Trace:
    def __init__(self, private=False):
        self.private = private
        self.counts = Counter()
        self.candidates = None
        self.ranked = None
        self.source = None
        self.fallback = None
        self.verified_ids = set()

    def public(self):
        return {'scope':'observed-retrieval-stages', 'counts':dict(sorted(self.counts.items())),
                'absence_not_proven':True}


@contextmanager
def trace(*, private=False):
    value = Trace(private)
    token = active.set(value)
    try:
        yield value
    finally:
        active.reset(token)


def requested(enabled):
    # Reuse an in-process benchmark's trace. The public flag cannot enable
    # private collection, and a disabled request has no trace allocation.
    return trace() if enabled and active.get() is None else nullcontext(active.get())


def count(name, value=1):
    current = active.get()
    if current is not None:
        current.counts[name] += value


def private_record(name, value):
    current = active.get()
    if current is not None and current.private:
        setattr(current, name, value)


def attach(result, value, budget):
    """Diagnostics must never displace a selected claim or exceed the budget."""
    if value is None:
        return result
    candidate = {**result, 'retrieval_diagnostics':value.public()}
    return candidate if len(canonical_json(candidate).encode()) <= budget else result
