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

## Recorded qualification: 2026-12-31

Code commit [b55c856](https://github.com/Ermak-P/Knowledge-/commit/b55c8560760ea2a763852b8df2e05e35d2344a20),
[Knowledge CI run 70](https://github.com/Ermak-P/Knowledge-/actions/runs/52967238674).
Windows, Linux and MSSQL jobs passed. The SQL job ran 62 tests and completed
the isolated prototypes and the million-record regression.

| Experiment | v8 | Prototype | Decision |
| --- | ---: | ---: | --- |
| J05 edge table + directional indexes, used bytes (600 nodes, 4801 edges) | 5144576 | 2998272 | 41.7% smaller; no promotion |
| J05 median full publication, five runs each | 758.91 ms | 701.443 ms | 7.6% faster median; noisy |
| J06 review metadata projection, used bytes (207 revisions, 205 reviewed) | 843776 | 65536 | 92.2% smaller projection; verify real review distribution |
| J06 metadata read p95 | 1.8 ms | 1.72 ms | Comparable; not full history latency |
| J07 complete graph vs independent header bytes | 44506 | 736 | Header only; summary retained (43772 bytes) |
| J07 complete graph read vs header-only read p95 | 5.463 ms | 1.791 ms | 67.2% lower on header-only microbenchmark |

J05 response digests and order matched in all four bounded query scenarios:

| Query | v8 p95 (ms) | Typed p95 (ms) |
| --- | ---: | ---: |
| symbols: both directions | 156.487 | 160.868 |
| impact: incoming | 49.158 | 56.397 |
| symbols: project filter + 1 KiB budget | 21.501 | 22.639 |
| symbols: outgoing + file filter | 49.565 | 64.28 |

The maximum p95 regression was 29.7%, above
the 5% gate. A smaller edge table is not sufficient justification to deploy
the prototype. Review metadata results are intentionally a large shared
reason (200 revisions) plus small independent batches, not a population
estimate for a real project. J07 is a reduced-data read, not a complete
end-to-end symbols speedup.

J08: 2,000 popular-term claims/evidence pairs p95 32.481 ms;
one claim with 64 evidence entries p95 9.257 ms.
Checkpoint logical bytes during extraction: 14774;
all checkpoint rows cleared after resumed publication. Three historical
NUnit storage revisions, renamed Confluence title, exact job receipt replay
and idempotency conflict rejection passed. Compressed review-batch archives
occupied 5421 logical bytes in this fixture.

The separate million-record regression returned p95 14.86, 24.11, 39.79
and 72.70 ms with 1, 5, 10 and 20 readers; mixed 20 readers/20 writes p95
60.38 ms. These are individual CI samples, not same-runner performance
comparisons to previous commits.

**J09: keep schema v8.** No production migration, no automatic upgrade and
no destructive action. A representative restored IPM/UMUH comparison is
still required before a schema change. J06 and J07 are the next candidates;
J05 in this form fails the latency gate.
