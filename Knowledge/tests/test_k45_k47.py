"""Regression contracts for confidence, impact budgets and maintenance errors."""

import io
import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from collections import Counter
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from confluence_fixtures import analyze_page, document
from fixtures import approve, initialized, legacy_addition
from knowledge.adapters.dsh.native_read import dispatch
from knowledge.core import (
    confluence,
    engineering_analysis,
    identity_migration,
    lifecycle,
    maintain_cli,
    maintenance,
    plan_storage,
    status_summary,
    storage_repack,
    trust,
)
from knowledge.core.access import consumer_scope
from knowledge.core.store import Store, create_tables
from knowledge.core.util import KnowledgeError, canonical_json


def cli(module, root, command, *args):
    return subprocess.run(
        [sys.executable, "-B", "-m", module, command, "--root", str(root), *args],
        capture_output=True,
        timeout=30,
        check=False,
    )


class ConfidenceTests(unittest.TestCase):
    def test_import_lookup_and_status_agree(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            store = initialized(root)
            cases = [
                ("plain", "", "requirement", True),
                ("space", " ", "requirement", True),
                ("newline", "\n", "requirement", True),
                ("tab", "\t", "requirement", True),
                ("nbsp", "\u00a0", "requirement", True),
                ("implementation", "", "implementation", False),
                ("historical", "", "historical", False),
                ("proposed", "", "proposed", False),
                ("paraphrase", " with further conditions", "requirement", False),
            ]
            findings = []
            expected = {}
            for name, suffix, role, confirmed in cases:
                statement = f"Synthetic {name} statement."
                findings.append({"statement": statement, "quote": statement + suffix, "role": role})
                expected[statement] = "CONFIRMED" if confirmed else "INFERRED"
            content = "\n\n".join(f["quote"] for f in findings) + "\nLast line.\n"
            source = confluence.register(store, document(content=content))["source"]
            analyze_page(store, source, findings)
            approve(store)
            before = store.path.read_bytes()
            records = store.export()["records"]["claims"]
            self.assertEqual(len(records), len(expected))
            for record in records:
                status = expected[record["statement"]]
                self.assertEqual(record["status"], status)
                self.assertEqual(store.lookup("claims", record["id"])["record"]["status"], status)
            totals = Counter(expected.values())
            summary = status_summary.inspect(root)["knowledge"]
            self.assertEqual(summary["status_totals"], totals)
            self.assertEqual(summary["confirmed_active"], totals["CONFIRMED"])
            self.assertEqual(before, store.path.read_bytes())

    def test_legacy_projection_uses_exact_prefix_and_active_matching_evidence(self):
        # Historical rows are deliberately inserted without upgrading their
        # provenance, to test the read projection over existing data.
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            store = Store(root)
            store.base.mkdir(parents=True)
            expected = {}
            with closing(sqlite3.connect(store.path)) as db:
                create_tables(db, store.project.identity, historical=True)
                cases = [
                    ("document", trust.DOCUMENT_PREFIX + "requirement", "\u2003\t", True),
                    ("wrong-text", trust.DOCUMENT_PREFIX + "requirement", " extra", False),
                    ("old-quote", trust.DOCUMENT_PREFIX + "requirement", "", False),
                    ("case", trust.DOCUMENT_PREFIX.upper() + "requirement", " extra", True),
                    ("model", "dsh-reviewed-source-v1", "", False),
                    ("historical", trust.DOCUMENT_PREFIX + "historical", "", False),
                ]
                for name, method, suffix, confirmed in cases:
                    statement = f"Synthetic {name}."
                    records = legacy_addition(name, statement)["records"]
                    claim, proof = records["claims"][0], records["evidence"][0]
                    claim["provenance"]["method"] = method
                    proof["description"] = statement + suffix
                    if name == "old-quote":
                        proof["status"] = "superseded"
                        # Valid active direct evidence, but only a paraphrase.
                        other = dict(
                            proof,
                            id="evidence.other",
                            status="active",
                            description=statement + " extra",
                        )
                        claim["evidence"].append(other["id"])
                        records["evidence"].append(other)
                    expected[name] = "CONFIRMED" if confirmed else "INFERRED"
                    for kind, values in records.items():
                        db.executemany(
                            "INSERT INTO records VALUES (?,?,?)",
                            [(v["id"], kind, canonical_json(v)) for v in values],
                        )
                db.commit()
            before = store.path.read_bytes()
            result = status_summary.inspect(root)
            self.assertFalse(result["database"]["revision_tracking"])
            self.assertEqual(result["knowledge"]["status_totals"], Counter(expected.values()))
            self.assertIsNone(result["knowledge"]["confirmed_active"])
            for name, status in expected.items():
                self.assertEqual(store.lookup("claims", name)["record"]["status"], status)
            self.assertEqual(before, store.path.read_bytes())
            # Upgrading seals the same historical records without changing them.
            lifecycle.upgrade(store, lifecycle.upgrade_preview(store)["fingerprint"])
            before = store.path.read_bytes()
            summary = status_summary.inspect(root)["knowledge"]
            self.assertEqual(summary["status_totals"], Counter(expected.values()))
            self.assertEqual(summary["confirmed_active"], Counter(expected.values())["CONFIRMED"])
            for name, status in expected.items():
                self.assertEqual(store.lookup("claims", name)["record"]["status"], status)
            self.assertEqual(before, store.path.read_bytes())


class ImpactBudgetTests(unittest.TestCase):
    def test_unavailable_graph_preserves_reason_across_transports(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            store = initialized(root)
            before = store.path.read_bytes()
            for paths in (
                [f"Core/Module{i:03}/SomeLongExampleName.cs" for i in range(24)],
                [f"Модуль/Класс{i:03}.cs" for i in range(24)],
            ):
                for budget in (256, 512, 2048):
                    with self.subTest(paths=paths[0], budget=budget):
                        args = ["--source-paths", *paths, "--max-bytes", str(budget)]
                        process = cli("knowledge.core.cli", root, "impact", *args)
                        self.assertEqual(process.returncode, 0, process.stderr)
                        raw = process.stdout.rstrip(b"\n")
                        native = dispatch(
                            root,
                            {
                                "tool": "knowledge_impact",
                                "arguments": {"source_paths": paths, "max_bytes": budget},
                            },
                        )
                        self.assertLessEqual(len(raw), budget)
                        self.assertLessEqual(len(native.encode("utf-8")), budget)
                        result = json.loads(raw)
                        self.assertEqual(result, json.loads(native))
                        self.assertEqual(result["result"], "semantic-primary-refresh-required")
                        self.assertTrue(result["partial"])
                        self.assertTrue(result["absence_not_proven"])
                        self.assertEqual(result["requested_path_count"], len(paths))
                        self.assertEqual(
                            result["requested_paths"],
                            sorted(paths)[: len(result["requested_paths"])],
                        )
                        if budget == 2048:
                            self.assertEqual(result["requested_paths"], sorted(paths))
            self.assertEqual(before, store.path.read_bytes())

    def test_missing_database_preserves_reason_and_does_not_create_store(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            store = Store(root)
            result = engineering_analysis.impact(
                store, source_paths=["Core/Source.cs"], max_bytes=256
            )
            self.assertEqual(result["result"], "knowledge-absent")
            self.assertEqual(result["requested_path_count"], 1)
            self.assertLessEqual(len(canonical_json(result).encode()), 256)
            self.assertFalse(store.path.exists())

    def test_impact_bounds_diagnostic_errors_without_losing_error_code(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            store = initialized(root)
            with closing(sqlite3.connect(store.path)) as db:
                db.execute("UPDATE metadata SET value=? WHERE key='project'", ("0" * 64,))
                db.commit()
            before = store.path.read_bytes()
            for budget in (256, 512, 2048):
                with self.subTest(budget=budget):
                    process = cli(
                        "knowledge.core.cli",
                        root,
                        "impact",
                        "--task",
                        "Synthetic",
                        "--max-bytes",
                        str(budget),
                    )
                    self.assertEqual(process.returncode, 1)
                    raw = process.stdout.rstrip(b"\n")
                    native = dispatch(
                        root,
                        {
                            "tool": "knowledge_impact",
                            "arguments": {"query": "Synthetic", "max_bytes": budget},
                        },
                    )
                    self.assertLessEqual(len(raw), budget)
                    self.assertLessEqual(len(native.encode()), budget)
                    response = json.loads(raw)
                    self.assertEqual(response, json.loads(native))
                    self.assertEqual(response["error"], "project-identity-mismatch")
                    if budget == 256:
                        self.assertTrue(response["details_truncated"])
                    if budget == 2048:
                        self.assertIn("next_action", response["details"])
            self.assertEqual(before, store.path.read_bytes())

    def test_invalid_budget_rejected_before_missing_database_exit(self):
        with tempfile.TemporaryDirectory() as temp:
            store = Store(Path(temp))
            for controls in ({"max_bytes": 255}, {"max_bytes": 1000001}, {"max_items": 0}):
                with (
                    self.subTest(controls=controls),
                    self.assertRaisesRegex(KnowledgeError, "invalid-engineering-budget"),
                ):
                    engineering_analysis.impact(store, query="Synthetic", **controls)


class MaintenanceInputTests(unittest.TestCase):
    COMMANDS = ("plans-clean", "storage-repack", "identity-apply", "apply")

    def test_invalid_documents_and_missing_approval_are_structured_and_readonly(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root = base / "project"
            root.mkdir()
            store = initialized(root)
            bad = base / "bad.json"
            bad.write_text("{invalid", encoding="utf-8")
            valid = base / "preview.json"
            valid.write_text('{"version":1,"operation":"storage-repack"}', encoding="utf-8")
            before = store.path.read_bytes()
            for command in self.COMMANDS:
                for args, expected in (
                    ([], "maintenance-input-required"),
                    (["--input", str(base / "missing.json")], "maintenance-input-unavailable"),
                    (["--input", str(base)], "maintenance-input-unavailable"),
                    (["--input", str(bad)], "invalid-json"),
                    (
                        ["--input", str(valid)],
                        {
                            "plans-clean": "exact-plan-maintenance-approval-required",
                            "storage-repack": "exact-storage-repack-approval-required",
                            "identity-apply": "exact-identity-preview-approval-required",
                            "apply": "maintenance-approval-required",
                        }[command],
                    ),
                ):
                    with self.subTest(command=command, args=args):
                        result = cli("knowledge.core.maintain_cli", root, command, *args)
                        self.assertEqual(result.returncode, 1)
                        self.assertNotIn(b"Traceback", result.stderr)
                        response = json.loads(result.stdout)
                        self.assertFalse(response["ok"])
                        self.assertEqual(response["error"], expected)
                        if expected.startswith("maintenance-input-"):
                            self.assertEqual(response["details"]["argument"], "--input")
                            self.assertEqual(response["details"]["command"], command)
                        self.assertEqual(before, store.path.read_bytes())
            status = cli("knowledge.core.maintain_cli", root, "status")
            self.assertEqual(status.returncode, 0)
            self.assertTrue(json.loads(status.stdout)["ok"])
            self.assertEqual(before, store.path.read_bytes())

    def test_reviewed_previews_still_apply_through_cli(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root = base / "project"
            root.mkdir()
            store = initialized(root)
            preview_path = base / "preview.json"
            for command, make_preview in (
                ("plans-clean", lambda: plan_storage.preview(root)),
                ("storage-repack", lambda: storage_repack.preview(root)),
                (
                    "apply",
                    lambda: maintenance.preview(
                        root, "backup", destination=str(base / "backup.zip")
                    ),
                ),
            ):
                with self.subTest(command=command):
                    preview = make_preview()
                    preview_path.write_text(canonical_json(preview["preview"]), encoding="utf-8")
                    result = cli(
                        "knowledge.core.maintain_cli",
                        root,
                        command,
                        "--input",
                        str(preview_path),
                        "--approve",
                        preview["fingerprint"],
                    )
                    self.assertEqual(result.returncode, 0, (result.stdout, result.stderr))
                    self.assertTrue(json.loads(result.stdout)["ok"])
                    self.assertTrue(store.validate()["ok"])

            moved = base / "moved"
            moved.mkdir()
            shutil.copytree(store.base, moved / ".knowledge")
            preview = identity_migration.preview(moved, store.project.identity, base / "migration")
            preview_path.write_text(canonical_json(preview["preview"]), encoding="utf-8")
            before = Store(moved).path.read_bytes()
            denied = cli(
                "knowledge.core.maintain_cli", moved, "identity-apply", "--input", str(preview_path)
            )
            self.assertEqual(denied.returncode, 1)
            self.assertEqual(
                json.loads(denied.stdout)["error"], "exact-identity-preview-approval-required"
            )
            self.assertEqual(before, Store(moved).path.read_bytes())
            result = cli(
                "knowledge.core.maintain_cli",
                moved,
                "identity-apply",
                "--input",
                str(preview_path),
                "--approve",
                preview["fingerprint"],
            )
            self.assertEqual(result.returncode, 0, (result.stdout, result.stderr))
            self.assertTrue(Store(moved).validate()["ok"])

    def test_permission_check_precedes_input_read(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for command in self.COMMANDS:
                stdout = io.StringIO()
                with (
                    self.subTest(command=command),
                    consumer_scope(),
                    redirect_stdout(stdout),
                    patch.object(sys, "argv", ["knowledge-maintain", command, "--root", str(root)]),
                ):
                    self.assertEqual(maintain_cli.main(), 1)
                self.assertEqual(json.loads(stdout.getvalue())["error"], "knowledge-readonly")
            self.assertFalse(Store(root).path.exists())
