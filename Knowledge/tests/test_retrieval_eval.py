"""Bilingual ranking regressions and opt-in evaluation of a real project."""
import argparse
import json
from pathlib import Path
from statistics import mean
from time import perf_counter
import unittest

from knowledge.core.retrieval import ContextEngine, estimated_tokens
from knowledge.core.store import Store
from knowledge.core.util import canonical_json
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
        self.assertEqual(report['cases'], 30)
        self.assertEqual(report['recall@5'], 1)
        self.assertEqual(report['missing_required_count'], 0)
        # Repeated queries must not change ranking or output.
        self.assertEqual(context('права'), context('права'))
        self.assertFalse(context('правило')['claims'])
        self.assertFalse(context('unrelatedxyz')['claims'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--cases', type=Path, required=True)
    args = parser.parse_args()
    store = Store(args.root)
    cases = json.loads(args.cases.read_text(encoding='utf-8'))
    print(json.dumps(evaluate(store.context, cases), ensure_ascii=False, indent=2))
