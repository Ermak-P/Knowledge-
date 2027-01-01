# SQL storage qualification, J05–J09

> Historical v8 experiments. The lab adapters and prototype scripts described below
> were retired when the production v9 layout was installed. For current setup
> and benchmarks, see the project README. J29 and J30 are intentionally skipped.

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
million-record benchmark. The follow-up emits JSON lines for J10, J12–J18 and retained J06/J08 scenarios; preserve the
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

## J10–J18 follow-up

The default server keeps schema 8 and all documented public response contracts.
The experiments below use the same disposable database and are not selectable
through the public API or by DSH. Existing J05–J09 measurements above remain a
historical baseline, not a same-run comparison.

| Task | Implemented change / verification |
| --- | --- |
| J10 | Exact incremental canonical UTF-8 budgeting across semantic symbols/edges/DI, architecture, claims plus evidence (atomic), lexical observations and engineering history/cases. Keep final boundary validation. Compare full rescanning with incremental budgeting on the same SQL graph and assert identical output. |
| J11 | Parse graph metadata once and reuse the validated object. Serialize engineering full history once for digest and wire size; serialize the reduced run header independently only when required. Preserve public digests and case history. |
| J12 | Bind the header and summary digests to one scope, source identity and original public graph digest in a versioned manifest. Reject mixed independently valid parts, wrong scope/identity and mismatched digest. Full architecture reads additionally reconstruct and verify the original public digest. |
| J13–J14 | Experimental integer endpoint keys, explicit stable kind codes, binary SHA-256 edge digests, composite scoped FKs, and two directional indexes. A scoped ID map returns public IDs in the traversal SQL without parsing node payload JSON. Include **all** ID map pages and indexes in storage comparison. Ordinals and original public proof digests remain unchanged. |
| J15 | Experimental header-only candidate reads for the real symbols/impact traverser; full architecture reconstructs the summary and verifies the public digest. Missing projection fails closed. Header-only checks detect inconsistent parts relative to the stored manifest and authoritative graph digest; they do not prove the unread summary or protect against an attacker rewriting both data and its digests. Both full and split copies coexist solely for comparison. |
| J16 | Actual approved lifecycle batches of 1, 2, 10, 24, 100 and 200 operations, with three reason lengths. Verify exact reconstructed revision metadata, compare logical payload and used projection pages including keys, and time five alternating reads. This is not a reduction estimate for the complete revisions table; real batch distribution and source metadata must still be measured. |
| J17 | Four real traversal scenarios, each checked against the same v8 response with 1/5/20 simultaneous readers, comparing v8, typed, header-only and combined paths. Five alternating warm rounds; report per-query sample counts, median and p95. Five full alternating edge publications, including compact map overhead. |
| J18 | Keep production schema 8; gate remains unchanged. A synthetic result cannot authorize v9. Compare restored representative IPM/UMUH copies, including cold/warm runs, total physical size, full publication and critical reads with concurrent writers before changing production DDL. |

The J12/J15 manifest must be installed and published transactionally with its
parts, never accepted from clients. For a future actual v9 design it should
be anchored in the authoritative graph catalog rather than a duplicated
projection. The existing v8 catalog stores the entire graph and verifies the
complete public digest on every read. No history or production data is
removed by J10–J18.


### J10 local CPU-only sanity check

On the same 600-node synthetic graph, attempt 100 node objects and 300 edge
objects in order with the old full-response serialization and incremental
budgeting. Ten alternating samples per variant; exact output equality and
public response digest at each budget. Median CPU wall time in milliseconds:

| UTF-8 bytes | Full rescan | Incremental |
| ---: | ---: | ---: |
| 1024 | 3.485 | 3.580 |
| 24000 | 51.331 | 3.069 |
| 65536 | 129.787 | 3.529 |

This is a budgeting-only stress case (not end-to-end search or SQL latency).
The small budget has no performance benefit in this fixture. The separate
SQL experiment measures real bounded graph queries on the same runner.

### Recorded J10–J18 qualification: 2026-12-31

Code [b1adc39](https://github.com/Ermak-P/Knowledge-/commit/b1adc395a56c616572f46aa10b71fa2851907924),
[Knowledge CI run 53007772004](https://github.com/Ermak-P/Knowledge-/actions/runs/53007772004).
Windows, Linux and MSSQL jobs passed. The MSSQL job ran all 67 tests,
the follow-up prototypes and the million-record regression. Full extracted
measurements: [sql-storage-qualification-j18.json](sql-storage-qualification-j18.json).

J10 actual v8 queries, five alternating samples per variant (ms, p95):

| Query | Full rescan | Incremental |
| --- | ---: | ---: |
| Symbols, both directions, 64 KiB | 157.486 | 94.349 |
| Impact, incoming, 24 KiB | 49.220 | 38.943 |
| Symbols, project, 1 KiB | 22.046 | 21.417 |
| Symbols, file, outgoing, 64 KiB | 49.158 | 37.872 |

J13/J14: 600 nodes and 4801 edges; v8 edge pages including indexes
5,144,576 bytes; compact edges **including the extra ID map and its indexes**
1,843,200 bytes (64.2% smaller). Five alternating full publications:
median 813.839 vs 710.978 ms (12.6% lower); individual runs varied from
~0.6 to ~4.3 seconds. Do not treat this publication difference as robust.

J12/J15: full metadata JSON 44,506 bytes, header 736 bytes; summary
43,772 bytes. Full decode p95 5.581 ms, projected header 2.181 ms.
The split projection is still extra storage in the experiment; the
full graph is retained. The architecture result and full graph digest
match and deliberately mixed parts are rejected.

J17 combined compact edges + split header vs optimized v8 (p95 ms, 5 warm
rounds, 40/50/100 samples per scenario with 1/5/20 readers respectively):

| Readers | Both-direction symbols | Incoming impact | Project, 1 KiB | File, outgoing |
| ---: | --- | --- | --- | --- |
| 1 | 98.092 → 40.142 | 41.581 → 22.863 | 23.430 → 18.661 | 42.113 → 21.703 |
| 5 | 299.003 → 122.403 | 131.078 → 66.246 | 66.338 → 48.068 | 113.999 → 59.863 |
| 20 | 1277.368 → 751.300 | 545.463 → 343.321 | 321.809 → 204.810 | 331.013 → 243.624 |

Every response matched exactly. The combined variant has 20.4–59.1% lower
p95 in this fixture; typed alone has a worst p95 regression of 24.1%,
while header alone has a worst regression of 3.3%. The combination is
the leading further candidate, not an authorized production schema.
Its total physical storage, full combined publication and cold/warm
real-corpus rates still need separate measurement.

J16 actual approved review batches: used projection bytes (full base table
keys included but excludes record payload/history common to both variants).
Use the recorded reason lengths, not assumptions about real workloads.

| Operations | 33 chars baseline → normalized | 259 chars | 1567 chars |
| ---: | --- | --- | --- |
| 1 | 16384 → 32768 | 16384 → 32768 | 16384 → 32768 |
| 2 | 16384 → 32768 | 16384 → 32768 | 16384 → 32768 |
| 10 | 16384 → 32768 | 32768 → 32768 | 57344 → 32768 |
| 24 | 32768 → 32768 | 40960 → 32768 | 114688 → 32768 |
| 100 | 65536 → 49152 | 114688 → 49152 | 425984 → 49152 |
| 200 | 106496 → 65536 | 204800 → 65536 | 835584 → 65536 |

Small batches do not justify splitting solely on physical allocation;
large shared reasons can benefit substantially. Median latency was close,
but the five-sample p95 for many individual cohorts rose (sample-size
limited); a history migration is not qualified. The page comparison
isolates one cohort at a time; it does not estimate page reuse across a
whole real history.

Million-record v8 context regression p95: 16.10, 25.88, 43.64 and
78.83 ms at 1/5/10/20 readers, mixed 20 readers + 20 writes 64.86 ms.
All checks passed; these are cross-run observations, not proof of a
same-run speedup or a formal previous-version latency gate.

**J18 decision:** retain schema v8. The combined compact-edge and
header-only design is a strong candidate for v9 on the measured synthetic
read workload. Do not promote typed-only storage or normalized review
metadata independently yet. Require authorized restored IPM/UMUH copies,
full publication and storage accounting, cold/warm and reader/writer
workloads, and lossless transfer/rollback verification before promotion.

## J19–J26 follow-up

The server stays on schema v8. The J19 guard rejects optimized Python and
requires a visible, empty user database before any bootstrap or snapshot
configuration. Never use a live database DSN for a benchmark. J20 returns
`semantic-response-budget-exceeded` when matching symbols were withheld by
the response budget. J21 limits ambiguous solution lists and accounts for
the final NUnit page cursor before committing each entry.

The new qualification runner is separate from the default server. It
requires two fresh disposable SQL databases, set via
`KNOWLEDGE_TEST_MSSQL_COMPARE_V8` and
`KNOWLEDGE_TEST_MSSQL_COMPARE_COMPACT`. CI provisions both. Run
`python tests/benchmark_mssql_qualification.py` from Knowledge after setup.
The full compact catalog stores the graph header in the primary graph row
and the architecture summary in a separate table, without duplicating
the original full metadata. It still includes the existing node JSON plus
its additional ID map in all physical measurements. It is not a production
schema or migration. The existing J05–J18 prototype remains for comparison.

- J22 compares complete graph used pages, including directional indexes,
  all other semantic tables, map and summary. The larger scenario includes
  the earlier project's retained graph and isolation fixture on both sides.
  Five replacements, first publication, changed publication, session CPU,
  logical reads, physical reads, transaction log bytes and measured
  Git/Roslyn initialization via the same server readiness path are recorded.
- J23 uses authenticated server reads and project-fenced publication to
  check exact old/new answers during both lock-based and snapshot reads.
  Fault injection rolls back a partly written graph, including a failure
  before summary publication. Restart, source change, missing projection,
  summary damage and project isolation are checked. Header-only reads
  verify the stored manifest and header, not the unread summary bytes.
  Full architecture reads verify the complete original public digest.
- J24 compares warm rounds and mixed reads for 1, 5 and 20 readers, with
  multiple start points, a dense hub, NUnit and architecture. Cold-buffer
  trials are enabled only by `KNOWLEDGE_TEST_DEDICATED_SQL=1` on a
  dedicated disposable instance: DBCC DROPCLEANBUFFERS affects the whole
  SQL instance. Never set that switch on a shared or production server.
  It records per-round samples and differential SQL counters. Cold and mixed
  samples are small, so p95 results are screening evidence, not precise
  tail-latency estimates. The gate reports each scenario, storage and
  publication deltas, and missing evidence instead of equating CI
  correctness with a v9 release.
- J25 copies the complete synthetic mixed revision history into two
  physical layouts, one with per-revision metadata and the other with
  full revision data plus shared review metadata and references. It checks
  every reconstructed history and verification, counts pages with keys,
  and times copy and history queries. Copy time is a storage transfer
  measurement, not full lifecycle API publication time.
- J26 preserves v8 pending representative IPM/UMUH results and verified
  history-preserving transfer and rollback. Qualification works on
  generated fixtures and actual Roslyn analysis of a generated Git repo;
  it does not have access to those production corpora. A release must
  qualify both the target operation and the other critical p95 values.

The candidate is intentionally private to the test subclass. The server
uses the unchanged v8 storage path by default, including initialization
and background publication. Its internal adapter hooks are not exposed
as configuration or RPC parameters.

### Profile a representative restored v8 copy

Use a SQL principal with only the required SELECT permissions (and the
standard schema/compatibility inspection rights). From `Knowledge`, set
`KNOWLEDGE_MSSQL_PROFILE` to the connection for the restored copy and run:

```powershell
python tests/profile_mssql_qualification.py --project IPM
python tests/profile_mssql_qualification.py --project UMUH
```

The optional `--snapshot` uses snapshot isolation only if already enabled.
No bootstrap, writes, configuration changes, or content export occur.
The output contains aggregate graph sizes, in/out degree statistics,
revision/payload sizes, and review batch size/reason-byte/source counts.
These scans may be expensive, and the default read-committed results need
a quiescent copy for repeatability. They calibrate the synthetic fixtures
but do not by themselves establish representative A/B qualification.

For independent longer runs, set the optional
`KNOWLEDGE_QUALIFICATION_WARM_ROUNDS`,
`KNOWLEDGE_QUALIFICATION_COLD_ROUNDS` and
`KNOWLEDGE_QUALIFICATION_MIXED_ROUNDS` (defaults 5/5/2).
The repeatability gate records paired p95 round extrema and distinguishes
a reproducible threshold violation from insufficient evidence. Fewer than
20 observations per variant or three paired rounds cannot certify a
scenario; therefore the default short cold/mixed trials are screening
runs and cannot independently authorize release. Increase the counts
on dedicated runners for a release qualification.

## J27–J31 · fresh installs only (2027-01-01)

Operator decision: there is no deployed MSSQL v8 database; the existing
Knowledge database is SQLite. J29 (representative IPM/UMUH comparison)
and J30 (existing MSSQL v8-to-v9 migration) are explicitly out of scope.
The earlier release requirements for existing MSSQL installs remain available
in the generic gate, but the current qualification selects the
`fresh-install-only` policy. A passing synthetic gate can only make the
candidate eligible for an operator's fresh-install schema review; no
schema change/bootstrap or SQLite data transfer is implemented here.

- J27: `SeekEdges` uses an explicitly bounded parameterized VALUES frontier
  and seeks on existing scope-local endpoint indexes. The original
  `TypedEdges` OPENJSON path is retained for direct A/B comparison on the
  *same* compact database. Both paths use identical public ID validation,
  ordering, per-node limits, proof decoding and graph digests.
- J28: `FastCatalog` validates the header once and hashes canonical stored
  parts directly, falling back to the original canonical-value hash if
  formatting differs. Full architecture still reconstructs every proof and
  validates the complete public graph digest. Partial corruption of unread
  summary bytes remains outside header-only reads, as before.
- J31: compare full per-revision JSON, the original three-table normalized
  scheme, and an inline nullable review reference in the revision core plus
  a single shared reason/source table. Measure full pages including indexes,
  six rotated copy rounds, paged history p95, and reconstruction of every
  revision and independent verification. Add 400 ordinary revisions through
  the actual proposal/review API to avoid a nearly all-batch synthetic history.
  Copy timing is not a full lifecycle API write benchmark. None of the
  experimental layouts is selectable by the production server.

The independent CI focused matrix job executes
`python tests/benchmark_mssql_focus.py` against three separate preflighted
disposable databases. It runs one kind of request per round (isolating SQL
CPU/logical reads), measures the original and revised frontier directly,
and compares all responses via the authenticated API for v8, original
compact and optimized compact readers. The full matrix job repeats the
existing SQL correctness, concurrency, storage, Roslyn initialization and
million-record integration suite with the optimized candidate. The existing
v8 schema remains unchanged until qualification supports an explicit
fresh-install release decision.

### Focused results and J31 follow-up

[First focused run](https://github.com/Ermak-P/Knowledge-/actions/runs/53057072166/job/164292821758)
passed on SQL Server. For a single normal outgoing frontier on 600 nodes,
median logical reads fell from 11284 to 52, with identical rows. With
48/60/120 observations per variant and request (1/5/20 readers), the
1-KiB project's depth-1 p95 was:

| Readers | v8 ms | Legacy compact ms | Optimized compact ms |
| ---: | ---: | ---: | ---: |
| 1 | 26.624 | 31.023 | 15.349 |
| 5 | 79.732 | 102.018 | 41.192 |
| 20 | 306.468 | 360.594 | 230.155 |

All aggregated architecture p95 measurements of the optimized reader were
within the 5% regression limit versus v8 (some per-round variation
remained). On 1818 synthetic revisions, inline references saved a small
additional amount of space and reduced history p95, but full replacement
copy time increased. To examine writing separately, add a fourth layout
with a project-local integer review reference and unique public review ID
in the shared table. Compare all four layouts on the same fixtures, record
per-round history p95, separate copy delete/insert times, and measure
committed inserts of review batches sized 1/24/200 and 24 ordinary
revisions into already populated tables. Setup deletions and integrity
checks are outside append timing. The short append series is a screen,
not full lifecycle API write performance or a production rollout decision.

[Second focused run](https://github.com/Ermak-P/Knowledge-/actions/runs/53057675985/job/164294768771)
reproduced the exact frontier logical-read reduction and the 1-KiB p95
improvement for both graph sizes. Architecture medians were close, but
several aggregate p95 values exceeded +5% on that runner, so the first
run alone is not proof of a release threshold. Extend architecture to
12 paired rounds, record Python CPU, and remove the discarded first-pass
graph/node copy from the shared proof reader. The public integrity checks
and output remain unchanged.

On the same 1818 revisions, integer keys reduced full used bytes from
4,751,360 (v8) to 1,523,712 (keyed), but VALUES insertion remained the
dominant cost of full copy and incremental append. Compare the same
physical v8 and keyed layouts with a constant-shape typed OPENJSON
transport as a separate variable. This is a bounded transient parameter,
not stored review JSON. Full content/integrity and paginated history
are checked, and only committed inserts are timed for the append trials.
