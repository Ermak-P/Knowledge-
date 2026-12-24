"""Cheap observational physical-health recommendation, never a repack preview."""
from .util import canonical_json, loads
from .lifecycle import now

KEY = 'storage-repack-observation-v1'
MIB = 1024 * 1024


def space(db):
    page, total, free = (db.execute('PRAGMA '+name).fetchone()[0]
                         for name in ('page_size','page_count','freelist_count'))
    return {'allocated_bytes':page*total,'free_bytes':page*free,
            'used_bytes':page*(total-free),'free_fraction':round(free/max(total,1),4)}


def mark(db):
    value={'at':now(),**space(db),
           'revisions':db.execute('SELECT COUNT(*) FROM revisions').fetchone()[0],
           'candidates':db.execute('SELECT COUNT(*) FROM queue').fetchone()[0]}
    db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',(KEY,canonical_json(value)))


def summary(db, revisions, candidates):
    result=space(db)
    row=db.execute('SELECT value FROM metadata WHERE key=?',(KEY,)).fetchone()
    baseline=None
    if row:
        try:
            value=loads(row[0])
            if isinstance(value,dict) and all(type(value.get(k)) is int for k in ('used_bytes','revisions','candidates')) and isinstance(value.get('at'),str):
                baseline=value
        except ValueError:pass
    result['last_repack_at']=baseline['at'] if baseline else None
    result['growth_bytes']=max(0,result['used_bytes']-baseline['used_bytes']) if baseline else None
    result['revision_growth']=max(0,revisions-baseline['revisions']) if baseline else None
    result['candidate_growth']=max(0,candidates-baseline['candidates']) if baseline else None
    reasons=[]
    if result['free_bytes']>=16*MIB and result['free_fraction']>=.15:reasons.append('free-pages')
    if baseline:
        if result['growth_bytes']>=32*MIB and (result['revision_growth']>=1000 or result['candidate_growth']>=1000):
            reasons.append('growth-since-repack')
    elif result['allocated_bytes']>=128*MIB:reasons.append('large-store-without-repack-baseline')
    return {**result,'recommended':bool(reasons),'reasons':reasons,
            'next_action':'/knowledge-update' if reasons else None,'estimate_only':True}
