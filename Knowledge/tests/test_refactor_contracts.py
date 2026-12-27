"""Contract regression fixtures captured before the structural refactoring."""
from copy import deepcopy
import hashlib
import unittest

from fixtures import addition, legacy_addition
from knowledge.core import plan_deduplication as dedup
from knowledge.core.util import canonical_json


def reconciliation_cases():
    """64 deterministic combinations: current facts, duplicates and proof aliases."""
    for mode in range(64):
        records = legacy_addition('existing', 'Fact 0.')['records'] if mode & 1 else {
            'claims': [], 'evidence': [], 'relationships': []}
        revisions = {'existing': {'revision': 1, 'lifecycle': 'active'}} if mode & 1 else {}
        pending = {}
        for i in range(6):
            name = 'candidate.' + str(i)
            statement = 'Fact ' + str(i % (2 if mode & 2 else 4)) + '.'
            value = legacy_addition(name, statement) if mode & 4 and i % 2 else addition(name, statement)
            claim = value['records']['claims'][0] if value['version'] == 1 else value['operations'][0]['payload']
            proof = value['records']['evidence'][0] if value['version'] == 1 else value['operations'][1]['payload']
            if mode & 8:
                proof['source'] = name + '.cs'
            if mode & 16 and i == 2:
                claim['provenance']['actor'] = 'another-reviewer'
            if mode & 32 and i == 5:
                claim['last_verified'] = '2026-11-25'
            pending[name] = value
        yield records, pending, revisions


def reconciliation_fingerprints():
    fingerprints = []
    for current, pending, revisions in reconciliation_cases():
        original = deepcopy((current, pending, revisions))
        events = []
        result = dedup.reconcile(current, pending, revisions, project='synthetic-repo',
                                 progress=lambda phase, **details: events.append([phase, details]))
        if original != (current, pending, revisions):
            raise AssertionError('Reconciliation mutated caller-owned records')
        fingerprints.append(hashlib.sha256(canonical_json([result, events]).encode()).hexdigest())
    # Eight fingerprints keep failures localized without committing bulky fixtures.
    return [hashlib.sha256(''.join(fingerprints[i:i+8]).encode()).hexdigest()
            for i in range(0, len(fingerprints), 8)]


class RefactorContracts(unittest.TestCase):
    def test_exact_reconciliation_matches_pre_refactor(self):
        self.assertEqual(reconciliation_fingerprints(), [
            '799f32f624cbb0735ff8246a29960e58ae8d136f42b15bfa3c34db4ef3ebac77',
            'f368741709751d4b8a87fc4b182426f30ef6b6c1b52bfa272e33a8bbf1f9abc2',
            'f66870f42abf3e06b0368e4e3d36642f31b9a23c3f22ccffe41ac03ecd9bc3bf',
            'c2d1b11b58617b3d5a52129b1c1ca2a93d28ea27bdbe6d0873f20b8e9a6f2559',
            '799f32f624cbb0735ff8246a29960e58ae8d136f42b15bfa3c34db4ef3ebac77',
            'f368741709751d4b8a87fc4b182426f30ef6b6c1b52bfa272e33a8bbf1f9abc2',
            'f66870f42abf3e06b0368e4e3d36642f31b9a23c3f22ccffe41ac03ecd9bc3bf',
            'c2d1b11b58617b3d5a52129b1c1ca2a93d28ea27bdbe6d0873f20b8e9a6f2559',
        ])

    def test_cli_writes_are_denied_before_touching_storage(self):
        from unittest.mock import patch
        from knowledge.core import cli
        from knowledge.core.access import consumer_scope
        from knowledge.core.util import KnowledgeError

        allowed = {
            'version', 'validate', 'context', 'lookup', 'status', 'export',
            'reconcile', 'history', 'scan-status', 'status-summary',
            'session-context', 'session-rules', 'session-review-sources',
            'memory-lookup', 'memory-inspect', 'memory-history', 'semantic-symbols',
            'impact', 'test-knowledge', 'traceability', 'decisions', 'overlay',
            'dictionary', 'architecture', 'runtime-knowledge', 'gaps', 'evaluate',
        }
        parser = cli.parser()
        command_options = next(action.choices for action in parser._actions if action.dest == 'command')
        with consumer_scope(), patch.object(cli, 'Store', side_effect=AssertionError('write reached storage')):
            for command in sorted(set(command_options) - allowed):
                with self.subTest(command=command):
                    args = parser.parse_args([command, '--root', 'not-used'])
                    with self.assertRaisesRegex(KnowledgeError, 'knowledge-readonly'):
                        cli.execute(args)
