# SQL storage qualification, J05–J09

## Release contract

SQL Server 2022, ODBC Driver 18, compatibility level >= 130, schema version **8**.
The experimental tables and codecs live under `tests/` and are not part of
`schema.sql`. The client still uses `/knowledge-init` to create the full
schema and populate a configured project, and the server still rejects
incompatible versions without modifying their data.

A synthetic experiment is not a migration decision. Use real, authorized,
restored copies of IPM and UMUH with the same trusted Git revisions and
Roslyn settings. Compare at least five runs, cold/warm separately; qualify
correctness first, then >= 15% improvement in storage (including indexes) or
target operation time, with <= 5% regression in other critical p95 latencies.
If variability is larger than the difference, keep v8.

## Reproduction on a disposable database

Provision a separate, empty SQL Server database and set the environment
variable `KNOWLEDGE_TEST_MSSQL_PROTOTYPE` to its DSN (never point it at a live
database). Install Knowledge and test requirements as in the Knowledge CI.
From the Knowledge directory run:

```powershell
python tests/benchmark_mssql_storage_prototypes.py
```

The script refuses a database already containing user tables. CI provisions
`KnowledgePrototypeTest` separately from the functional tests and the
million-record benchmark. It emits JSON lines J05 through J09; preserve the
whole log together with the original J01 statistics. Drop the disposable
database after collecting results, not any shared Knowledge database.

| Item | Comparison and correctness contract |
| --- | --- |
| J05 | v8 JSON edges vs typed edges using the same node IDs, scope keys, file proofs, public BFS, order, budgets, and digest. Directional indexes are rebuilt before comparing used pages. Five alternating full publications include both initial load and replacement. Endpoint IDs are batch recovered from existing node JSON; duplicates on different lines and self-loops are retained. The alternate table has composite endpoint and file FKs. |
| J06 | Normalize shared review reason and source per project/review ID in a projection; read per-revision lifecycle and successor using a join. Use actual API-reviewed synthetic batches, including reject/replay, retire, reactivate, supersede, source attestation and ordinary null metadata. Projection pages include key overhead; measure complete revisions table plus new indexes on real data before a release. |
| J07 | Measure full graph decode vs independently checked header projection and reconstruct the full original public digest. Count repeated node fields and DI bytes; keep unresolved DI entries. File identity is checked again after a restarted worker resumes extracted checkpoints. |
| J08 | Hot term query against thousands of linked claims/evidence, revision-specific NUnit case readback (storage-layer historical records; public run creation remains immutable), same Confluence version with changed title, durable checkpoint and compacted-job receipt replay. Report logical per-column sizes and table/index used pages. |
| J09 | Retain v8 until representative measurements justify a compatible release or a separately qualified migration. Neither v8 DDL nor DSH protocol is modified by this experiment. |

The full graph query is shared between the two edge variants; test-only
store injection never enters the public request contract. J07's split header
test measures the potential benefit of not decoding architecture data, not a
full alternate production query. J06 deliberately does not unpack compressed
review batch archives on every history read. None of the test fixtures are
business evidence.

## If an incompatible schema is selected later

1. Decide the exact DDL based on representative measurements, allocate the
   next schema version, and update SQL bootstrap, server and DSH checks,
   tests, documentation and fixtures together. Keep the existing empty
   database bootstrap and readiness checks.
2. On a separate restored copy, inventory every project, membership,
   principal, record and revision, review/verification and audit record,
   decision, document version/body, job/receipt and derived source/semantic
   index. Record counts, semantic public digests, revision IDs, receipt
   digests and query responses; compare full histories, not just current rows.
3. Build and verify a lossless version-specific transfer. Restore FK order,
   preserve stable IDs and exact Unicode/digests, and rebuild derived indexes
   only from the same authorized Git refs. Never delete or regenerate manual
   decisions, attestations, history or receipts.
4. Before production cutover, take a tested restorable backup, fence all
   writers/workers and new enqueues, complete the final copy and integrity
   comparison. Reject on any mismatch. Test old and new service/client
   combinations, project isolation, restart and retry receipts.
5. Keep the previous database and compatible service available for rollback.
   Test read-only cutover back to v8 before allowing new writes. After new
   writes begin, rollback requires reconciliation (no silently lost writes).
   The version switch is a separate operator-approved deployment, not an
   implicit /knowledge-init upgrade.
