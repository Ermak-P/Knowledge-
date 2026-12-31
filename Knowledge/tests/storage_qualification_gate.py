"""Pure qualification, with explicit missing evidence and per-scenario decisions."""
from statistics import median


def ratio(baseline,candidate):
    if baseline<=0:raise ValueError('baseline must be positive')
    return candidate/baseline


def assess(profiles,*,representative=False,transfer_verified=False,fresh_install_only=False):
    """No result can authorize a schema change automatically.

    Round extrema are a conservative repeatability screen, not a confidence
    interval. Small samples and threshold-crossing rounds cannot certify p95.
    """
    results=[]
    for p in profiles:
        checks=[]
        for row in p['reads']:
            change=ratio(row['v8']['p95_ms'],row['compact']['p95_ms'])-1
            rounds=row.get('paired_p95_ms',{})
            baseline=rounds.get('v8',[]);candidate=rounds.get('compact',[])
            spread=[ratio(a,b)-1 for a,b in zip(baseline,candidate)] if len(baseline)==len(candidate) else []
            n=min(row['v8'].get('samples',0),row['compact'].get('samples',0))
            sufficient=n>=20 and len(spread)>=3
            if sufficient and change>.05 and min(spread)>.05:status='fail'
            elif sufficient and change<=.05 and max(spread)<=.05:status='pass'
            else:status='insufficient-data'
            checks.append({'scenario':row['scenario'],'change':change,'status':status,'pass':status=='pass',
                           'samples_per_variant':n,'observed_round_range':[min(spread),max(spread)] if spread else None})
        size_gain=1-ratio(p['storage']['v8'],p['storage']['compact'])
        pub_gain=1-ratio(median(p['publication']['v8']),median(p['publication']['compact']))
        pairs=[1-ratio(a,b) for a,b in zip(p['publication']['v8'],p['publication']['compact'])]
        pub_pass=len(pairs)>=5 and pub_gain>=-.05 and min(pairs)>=-.05
        pub_fail=len(pairs)>=5 and pub_gain<-.05 and max(pairs)<-.05
        read_gains=[-c['observed_round_range'][1] for c in checks if c['pass']]
        target_gain=max([size_gain,min(pairs) if pub_pass else 0]+read_gains)
        correctness=p['correctness']
        if not correctness or pub_fail or any(c['status']=='fail' for c in checks):
            status='fail'
        elif not (pub_pass and checks and all(c['pass'] for c in checks)):
            status='insufficient-data'
        elif target_gain<.15:
            status='fail'
        else:status='pass'
        results.append({'profile':p['name'],'status':status,'storage_gain':size_gain,'publication_gain':pub_gain,
                        'publication_round_gain_range':[min(pairs),max(pairs)] if pairs else None,
                        'critical_reads':checks,'publication_regression':pub_gain<-.05,'correctness':correctness})
    qualified=bool(results) and all(r['status']=='pass' for r in results)
    synthetic='pass' if qualified else 'fail' if any(r['status']=='fail' for r in results) else 'insufficient-data'
    missing=[]
    if not fresh_install_only:
        if not representative:missing.append('representative-ipm-umuh')
        if not transfer_verified:missing.append('lossless-transfer-and-rollback')
    release=('eligible-for-fresh-install-review' if fresh_install_only else 'eligible-for-operator-release-review') if qualified and not missing else 'retain-v8'
    return {'profiles':results,'synthetic_gate':synthetic,
            'missing':missing,'production_schema':8,
            'policy':'fresh-install-only' if fresh_install_only else 'existing-install',
            'release':release}
