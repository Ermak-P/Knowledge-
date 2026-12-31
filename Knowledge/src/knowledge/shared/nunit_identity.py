"""One method identity policy for NUnit inventory and reviewed trace links.

XML names do not identify C# overloads or same-named types across assemblies.
A reviewed choice is recorded separately from a unique static name match.
"""
from collections import defaultdict
from datetime import datetime

SCOPE=('revision','solution','configuration','target')


def method_name(case):
    return case['method'] or case['fullname'].split('(',1)[0]


def index(nodes):
    names=defaultdict(list)
    for node in nodes:
        test=node.get('test') or {}
        if test.get('is_test'):names[test['full_name']].append(node['id'])
    return names


def mapping(names,case,selected=None,review=None):
    candidates=names.get(method_name(case),[])
    unique=len(candidates)==1 and (selected is None or selected==candidates[0])
    state='unique-static-method-name' if unique else 'unmapped' if not candidates else 'mismatch' if selected is not None and selected not in candidates else 'ambiguous'
    if review and selected in candidates and not unique:state='operator-reviewed'
    return {'kind':state,'unique':unique,'candidate_count':len(candidates),
            **({'symbol_id':selected} if selected is not None else {}),
            **({'review':review} if review else {})}


def time(value):
    try:
        stamp=datetime.fromisoformat(value)
        return stamp if stamp.tzinfo is not None and stamp.utcoffset() is not None else None
    except (ValueError,TypeError,OverflowError):return None


def latest_observations(rows):
    """Use explicit timezone-aware NUnit timestamps, never import order.

    Supersession is only within the exact method/requirement, build scope and
    parameterized case name. Missing/tied or manual identities cannot silently
    erase a result. Retain all observations for audit, including superseded.
    """
    groups=defaultdict(list)
    for row in rows:
        key=(row['binding'],tuple(row['scope'][k] for k in SCOPE),row['fullname'],row['method'])
        groups[key].append(row)
    for values in groups.values():
        dated=[time(x['reported_at']) for x in values]
        # Do not infer order for un-timestamped runs. A manually selected
        # ambiguous method can never establish supersession.
        newest=max((t for t in dated if t is not None),default=None)
        cases=defaultdict(set)
        for row in values:cases[row['run']].add(row['case'])
        # Custom NUnit display names can collide inside a run. Distinct
        # result IDs with the same reported full name are not ordered cases.
        effective=[r for r,t in zip(values,dated) if t==newest and r['mapping']['unique']] if all(len(ids)==1 for ids in cases.values()) else []
        for row,stamp in zip(values,dated):
            row['superseded']=bool(row['mapping']['unique'] and stamp is not None and newest is not None and stamp<newest and effective)
            if row['superseded']:row['superseded_by']=sorted({r['run'] for r in effective})
    return rows
