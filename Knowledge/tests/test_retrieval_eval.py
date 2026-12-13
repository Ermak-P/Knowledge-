"""Bilingual ranking regressions and opt-in evaluation of a real project."""
import argparse
import json
import sqlite3
from pathlib import Path
from statistics import mean
from time import perf_counter
import unittest

from knowledge.core.retrieval import (ContextEngine, estimated_tokens, tokenize,
                                      expand, STOPWORDS, _canonical_form, entry)
from knowledge.core.store import Store
from knowledge.core.util import canonical_json, canonical_source
from fixtures import legacy_addition


def evaluate(context, cases):
    rows = []
    for case in cases:
        expected = set(case['expected'])
        required = set(case.get('required', expected))
        if not expected or not required <= expected:
            raise ValueError('Expected IDs must be nonempty and contain required IDs')
        start = perf_counter()
        response = context(case['task'])
        latency = (perf_counter() - start) * 1000
        if not response['ok']:
            raise ValueError(response)
        claims = response['claims'][:10]
        ids = [claim['id'] for claim in claims]
        rows.append({
            'task': case['task'],
            'recall@5': len(expected.intersection(ids[:5])) / len(expected),
            'recall@10': len(expected.intersection(ids)) / len(expected),
            'precision@5': len(expected.intersection(ids[:5])) / 5,
            'missing_required': sorted(required - set(ids)),
            'irrelevant_claim_tokens_estimate': sum(estimated_tokens(canonical_json(c)) for c in claims if c['id'] not in expected),
            'latency_ms': round(latency, 3),
        })
    if not rows:
        raise ValueError('At least one reviewed case is required')
    return {'cases': len(rows),
            **{metric: mean(row[metric] for row in rows) for metric in ('recall@5', 'recall@10', 'precision@5', 'irrelevant_claim_tokens_estimate', 'latency_ms')},
            'missing_required_count': sum(len(row['missing_required']) for row in rows),
            'results': rows}

def compare_rankers(records, cases):
    """Test-only FTS5 baseline, same active records and normalized query terms."""
    claims = {c['id']: c for c in records['claims'] if c['status'] == 'CONFIRMED'}
    evidence = {e['id']: e for e in records['evidence']}
    engine = ContextEngine()
    lexical = evaluate(lambda task: engine.assemble(records, task, max_tokens=1000000), cases)
    start = perf_counter()
    with sqlite3.connect(':memory:') as db:
        db.execute('CREATE VIRTUAL TABLE ranking USING fts5(identifier UNINDEXED, identifiers, statement, evidence)')
        def terms(text):
            return ' '.join(sorted({_canonical_form(t) for t in tokenize(text)}))
        db.executemany('INSERT INTO ranking VALUES (?,?,?,?)', (
            (identifier, terms(identifier), terms(claim['statement']),
             terms(' '.join(str(canonical_source(evidence[i])) + ' ' +
                            str(evidence[i].get('location', '')) + ' ' + evidence[i].get('description', '')
                            for i in claim['evidence'] if i in evidence)))
            for identifier, claim in claims.items()))
        build_ms = round((perf_counter() - start) * 1000, 3)
        def search(task):
            query = ' OR '.join('"'+t+'"' for t in sorted(expand(tokenize(task)-STOPWORDS)))
            ids = db.execute('SELECT identifier FROM ranking WHERE ranking MATCH ? '
                             'ORDER BY bm25(ranking,0,3,1,0.5), identifier LIMIT 10', (query,)) if query else []
            return {'ok': True, 'claims': [entry(claims[i]) for i, in ids]}
        fts = evaluate(search, cases)
    return {'lexical': lexical, 'fts5': fts, 'fts5_index_build_ms': build_ms}


class RetrievalEvalTests(unittest.TestCase):
    def test_bilingual_rankings(self):
        # Synthetic assertions, not claims about production IPM.
        topics = [
            ('access', 'Permission controls access.', 'permissions', 'права', 'разрешения'),
            ('publish', 'Content publication is scheduled.', 'publication', 'публикация', 'публикации'),
            ('validate', 'Validation rejects invalid input.', 'validation', 'валидация', 'проверка'),
            ('status', 'State tracks completion.', 'state', 'состояние', 'статус'),
            ('config', 'Configuration selects the endpoint.', 'configuration', 'конфигурация', 'настройки'),
            ('create', 'Generation assigns identifiers.', 'generation', 'генерация', 'создание'),
            ('database', 'Database persists records.', 'database', 'таблица', 'таблицы'),
            ('architecture', 'Architecture defines boundaries.', 'architecture', 'архитектура', 'архитектуры'),
            ('interface', 'Interface defines operations.', 'interface', 'интерфейс', 'интерфейсы'),
            ('dependency', 'Dependency links components.', 'dependency', 'зависимости', 'зависимость'),
        ]
        records = {'claims': [], 'evidence': [], 'relationships': []}
        cases = []
        for name, statement, *queries in topics:
            identifier = 'synthetic.' + name
            for kind, items in legacy_addition(identifier, statement)['records'].items():
                records[kind].extend(items)
            cases.extend({'task': query, 'expected': [identifier]} for query in queries)
        engine = ContextEngine()
        def context(task):
            return engine.assemble(records, task, max_tokens=16000)
        report = evaluate(context, cases)
        self.assertEqual(report['cases'], len(cases))
        for row in report['results']:
            with self.subTest(query=row['task']):self.assertEqual(row['recall@5'],1)
        self.assertEqual(report['recall@5'], 1)
        self.assertEqual(report['missing_required_count'], 0)
        # Repeated queries must not change ranking or output.
        self.assertEqual(context('права'), context('права'))
        self.assertFalse(context('правило')['claims'])
        self.assertFalse(context('unrelatedxyz')['claims'])
        try:
            comparison = compare_rankers(records, cases)
        except sqlite3.OperationalError as error:
            if 'no such module: fts5' not in str(error):
                raise
        else:
            self.assertEqual(comparison['fts5']['recall@5'], 1)
            self.assertEqual(comparison['lexical']['recall@5'], 1)


    def test_specific_test_query_ranks_above_generic_project_claims(self):
        records={'claims':[],'evidence':[],'relationships':[]}
        for identifier,statement in [
            ('synthetic.shared_fixture','Integration tests reuse SharedFixture for database initialization.'),
            ('synthetic.unit_fixture','Unit tests use isolated in-memory test doubles.'),
            ('synthetic.database','Database initialization validates configuration.'),
            ('synthetic.coding','Coding reuses shared database methods.'),
            ('synthetic.architecture','Project boundaries identify test dependencies.'),
        ]:
            for kind,items in legacy_addition(identifier,statement)['records'].items():records[kind].extend(items)
        engine=ContextEngine()
        for query in ('integration tests SharedFixture','SharedFixture database initialization'):
            with self.subTest(query=query):
                result=engine.assemble(records,query,max_tokens=16000)
                self.assertEqual(result['claims'][0]['id'],'synthetic.shared_fixture')
        self.assertFalse(engine.assemble(records,'unrelatedxyz')['claims'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--cases', type=Path, required=True)
    parser.add_argument('--compare-fts5', action='store_true')
    args = parser.parse_args()
    from knowledge.core.access import consumer_scope
    from knowledge.core import lifecycle
    cases = json.loads(args.cases.read_text(encoding='utf-8'))
    with consumer_scope(True):
        store = Store(args.root)
        report = {'context': evaluate(store.context, cases)}
        if args.compare_fts5:
            with store.connection() as db:
                records = lifecycle.active(store, db, store._records(db))
            report['ranking_comparison'] = compare_rankers(records, cases)
    print(json.dumps(report, ensure_ascii=False, indent=2))
