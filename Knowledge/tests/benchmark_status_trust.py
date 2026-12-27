"""Measure read-only status on 25,000 synthetic claims and their revisions."""

import argparse
import json
import sqlite3
import tempfile
from contextlib import closing
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from statistics import median
from time import perf_counter

from fixtures import legacy_addition
from knowledge.core import lifecycle, status_summary, trust
from knowledge.core.store import Store, create_tables
from knowledge.core.util import canonical_json


def populate(store):
    store.base.mkdir()
    with closing(sqlite3.connect(store.path)) as db:
        create_tables(db, store.project.identity, historical=True)
        for i in range(25000):
            name = f"claim.{i}"
            statement = f"Synthetic requirement {i} concerning a distinct observable operation."
            records = legacy_addition(name, statement)["records"]
            claim, evidence = records["claims"][0], records["evidence"][0]
            if i % 2:
                claim["provenance"]["method"] = trust.document_method("requirement")
            evidence["description"] = statement + (" \n" if i % 4 == 1 else "")
            for kind, group in records.items():
                db.executemany(
                    "INSERT INTO records VALUES (?,?,?)",
                    [(item["id"], kind, canonical_json(item)) for item in group],
                )
        lifecycle.initialize_revisions(db)
        db.commit()


def baseline(path):
    spec = spec_from_file_location("knowledge.core._baseline_status", path)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.inspect


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, help="Optional trusted pre-fix status_summary.py")
    args = parser.parse_args()
    checks = [("current", status_summary.inspect)]
    if args.baseline:
        checks.insert(0, ("baseline", baseline(args.baseline)))
    with tempfile.TemporaryDirectory() as tmp:
        store = Store(Path(tmp))
        populate(store)
        previous = store.path.read_bytes()
        result = {"size_bytes": len(previous), "claims": 25000, "samples_ms": {}, "totals": {}}
        for i in range(8):
            # Alternate execution order, and exclude one warm-up per variant.
            for name, inspect in checks if i % 2 else reversed(checks):
                started = perf_counter()
                value = inspect(store.project.root)
                elapsed = (perf_counter() - started) * 1000
                result["samples_ms"].setdefault(name, []).append(round(elapsed, 2))
                result["totals"][name] = value["knowledge"]["status_totals"]
        assert result["totals"]["current"] == {"CONFIRMED": 25000}
        assert previous == store.path.read_bytes()
        result["median_ms"] = {k: round(median(v[1:]), 2) for k, v in result["samples_ms"].items()}
        print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
