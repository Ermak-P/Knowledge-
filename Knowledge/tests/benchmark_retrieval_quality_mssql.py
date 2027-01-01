"""Real MSSQL retrieval benchmark on invented, independently seeded records.

Only runs against an empty, dedicated KnowledgeQualityTest database.
Never point this fixture writer at the operator's Knowledge database.
"""
import argparse
import hashlib
import os
from pathlib import Path
import tempfile

from benchmark_retrieval_quality import Sql, profile, verify_locators, write_json
from retrieval_quality import record_ref, synthetic_fixture, summarize, validate_dataset
from server_fixtures import fixture, git
from knowledge.server.mssql import SqlServer
from knowledge.shared.util import canonical_json, digest, require, KnowledgeError


def prepare_fixture(root, project, records):
    """Build committed source independently of any retrieval result."""
    fixture(root)
    for claim, proof in zip(records['claims'], records['evidence'], strict=True):
        name = claim['id'].replace('.', '')
        path = 'Core/' + name + '.cs'
        raw = ('// ' + claim['statement'] + '\npublic class ' + name + ' {}\n').encode()
        (root / path).write_bytes(raw)
        claim.update(status='INFERRED', last_verified=None)
        proof.update(source=path, location=path+'#L1', content_hash='sha256:'+hashlib.sha256(raw).hexdigest(),
                     description=claim['statement'])
    git(root, 'add', '.')
    git(root, 'commit', '-m', 'independent quality fixture '+project)
    ref = 'refs/remotes/origin/main'
    git(root, 'update-ref', ref, 'HEAD')
    return {'root': str(root), 'ref': ref}


def seed(db, roots):
    dataset, corpus = synthetic_fixture()
    tokens = {}
    for project, scope in dataset['projects'].items():
        config = prepare_fixture(Path(roots[project]), project, corpus[project])
        author = db.provision('quality-fixture', project, project+'-author', 'contributor')
        reviewer = db.provision('quality-fixture', project, project+'-reviewer', 'reviewer')
        tokens[project] = db.provision('quality-fixture', project, project+'-reader', 'reader')
        db.execute(author, project, 'enqueue', {'kind':'refresh-source','key':'quality-fixture'})
        require(db.source_work_once({project:config}), 'quality-fixture-source-job-missing')
        status = db.execute(author, project, 'source_status', {})
        require(status.get('state')=='captured', 'quality-fixture-source-missing')
        scope.update(commit=status['revision'], source_identity=status['identity'])
        records = corpus[project]
        proposal = db.execute(author, project, 'submit',
                              {'expected_generation':0,'records':records})['id']
        db.execute(reviewer, project, 'review',
                   {'id':proposal,'decision':'approved','confirm_source':True,
                    'source_revision':scope['commit'],'source_identity':scope['source_identity']})
        for case in dataset['cases']:
            if case['project']==project:
                case['commit']=scope['commit']
        # Bind IDs to exact records, never search hits. The independently
        # generated claims and committed evidence are the expected content.
        expected = {r['id']:r for kind in ('claims','evidence') for r in records[kind]}
        for key, ref in dataset['catalog'].items():
            if ref['project']!=project:
                continue
            identifier=ref['locator']['id']
            kind=ref['kind']
            result=db.execute(tokens[project], project, 'lookup',
                              {'id':identifier,'kind':'claims' if kind=='claim' else 'evidence'})
            require(result.get('lifecycle')=='active', 'quality-fixture-record-not-active')
            item=result['record']
            if kind=='claim':
                require(item['status']=='CONFIRMED' and item['statement']==expected[identifier]['statement']
                        and item['evidence']==expected[identifier]['evidence'], 'quality-fixture-claim-mismatch')
            else:
                require(item==expected[identifier], 'quality-fixture-evidence-mismatch')
            dataset['catalog'][key]=record_ref(project,scope['commit'],kind,ref['authority'],item)
    return validate_dataset(dataset),tokens


def run(output, server_build):
    dsn=os.environ['KNOWLEDGE_TEST_MSSQL_QUALITY']
    db=SqlServer(dsn)
    # A specific database name AND an empty database are required before
    # any writes. CI creates the database on a disposable loopback instance.
    with db.transaction() as c:
        require(c.execute('SELECT DB_NAME()').fetchone()[0]=='KnowledgeQualityTest',
                'quality-fixture-database-name')
        require(not c.execute('SELECT TOP (1) object_id FROM sys.objects WHERE is_ms_shipped=0').fetchone(),
                'quality-fixture-database-not-empty')
    db.initialize()
    with tempfile.TemporaryDirectory(prefix='knowledge-quality-sql-') as tmp:
        roots={p:str(Path(tmp)/p) for p in ('SyntheticAlpha','SyntheticBeta')}
        for root in roots.values():
            Path(root).mkdir()
        dataset,tokens=seed(db,roots)
        # Use the production SQL evaluator and only reader-role API tokens.
        # Restore the environment even if the benchmark fails.
        import json
        old=os.environ.get('KNOWLEDGE_QUALITY_TOKENS')
        os.environ['KNOWLEDGE_QUALITY_TOKENS']=json.dumps(tokens)
        try:
            adapter=Sql(dsn)
            verify_locators(dataset,adapter,roots)
            cases=dataset['cases']
            profiles=[]
            rows=None
            for workers in (1,5,10,20):
                first,load=profile(adapter,dataset,cases,'retrieval-only',workers,3,100)
                if rows is None:
                    rows=first
                else:
                    require([r['delivery_digest'] for r in rows]==[r['delivery_digest'] for r in first],
                            'quality-fixture-concurrent-delivery-drift')
                profiles.append(load)
            require(all(r['candidate_recall'] is not None and r['ranked_recall'] is not None
                        for r in rows if r['answerable']), 'quality-fixture-missing-stage-measurement')
            require(all(not p['unstable_cases'] and not any(p[k] for k in (
                        'failed_responses','byte_cap_violations','stale_authority','stale_scope','cross_project_sentinels'))
                        for p in profiles),'quality-fixture-integrity-failure')
            require(all(r['complete'] for r in rows if r['category']=='exact'),
                    'quality-fixture-exact-query-regression')
            report={'version':1,'qualification':'synthetic-real-mssql-not-production',
                    'server_build_label':server_build,'dataset_digest':digest(dataset),
                    'transport':'sql','summary':summarize(rows),
                    'multi_source':summarize([r for r in rows if r['multi_source']]),
                    'per_category':{k:summarize([r for r in rows if r['category']==k])
                                    for k in sorted({r['category'] for r in rows})},
                    'profiles':profiles,'rows':rows}
            write_json(output,report)
            print('QUALITY_MSSQL_SUMMARY '+canonical_json({k:v for k,v in report.items() if k!='rows'}))
        finally:
            if old is None:
                os.environ.pop('KNOWLEDGE_QUALITY_TOKENS',None)
            else:
                os.environ['KNOWLEDGE_QUALITY_TOKENS']=old


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output',required=True)
    parser.add_argument('--server-build',required=True)
    args=parser.parse_args()
    try:
        run(args.output,args.server_build)
    except Exception as error:
        # Never expose credentials, paths or driver text.
        raise SystemExit('MSSQL quality benchmark failed: '+
                         (error.code if isinstance(error,KnowledgeError) else type(error).__name__)) from None
