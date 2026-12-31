"""Pure qualification, with explicit missing evidence and per-scenario decisions."""
from statistics import median


def ratio(baseline,candidate):
    if baseline<=0:raise ValueError('baseline must be positive')
    return candidate/baseline


def assess(profiles,*,representative=False,transfer_verified=False):
    """No synthetic-only result can authorize a schema change."""
    results=[]
    for p in profiles:
        checks=[]
        for row in p['reads']:
            change=ratio(row['v8']['p95_ms'],row['compact']['p95_ms'])-1
            checks.append({'scenario':row['scenario'],'change':change,'pass':change<=.05})
        size_gain=1-ratio(p['storage']['v8'],p['storage']['compact'])
        pub_gain=1-ratio(median(p['publication']['v8']),median(p['publication']['compact']))
        target_gain=max([size_gain,pub_gain]+[-c['change'] for c in checks])
        pub_regression=pub_gain<-.05
        correctness=p['correctness']
        measured=bool(checks and len(p['publication']['v8'])>=5 and len(p['publication']['compact'])>=5)
        passed=correctness and not pub_regression and target_gain>=.15 and all(c['pass'] for c in checks)
        results.append({'profile':p['name'],'status':'insufficient-data' if not measured else 'pass' if passed else 'fail',
                        'storage_gain':size_gain,'publication_gain':pub_gain,'critical_reads':checks,
                        'publication_regression':pub_regression,'correctness':correctness})
    qualified=bool(results) and all(r['status']=='pass' for r in results)
    missing=[]
    if not representative:missing.append('representative-ipm-umuh')
    if not transfer_verified:missing.append('lossless-transfer-and-rollback')
    return {'profiles':results,'synthetic_gate':'pass' if qualified else 'fail',
            'missing':missing,'production_schema':8,
            'release':'eligible-for-operator-release-review' if qualified and not missing else 'retain-v8'}
