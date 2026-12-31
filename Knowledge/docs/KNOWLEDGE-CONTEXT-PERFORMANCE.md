> Historical design notes. Not current setup or migration instructions; see [README](../README.md) for the SQL Server-only release.

# Knowledge context performance on large repositories

A Knowledge context request on a large native Windows checkout timed out while
validating source paths. The captured stack was
Store.context -> lifecycle.active -> analysis_scope -> inventory -> safe_path
-> linked -> pathlib.lstat/stat. A separate SQLite quick check completed
immediately; this correction addresses source-analysis overhead, not database
repair or a schema migration.

## Changes

- Inspect each path component with one fresh lstat. Use that result to check
  symbolic links, Windows reparse attributes and the target's type/link count.
  Every ancestor is still checked on each call. No persistent path-trust cache,
  new path exclusion or antivirus exemption is introduced.
- Resolve source-file partitions by nearest project directory instead of
  comparing every file against every project. Nested projects, same-directory
  ambiguity, deterministic ordering and inventory identity retain their rules.
- Run complete ambiguity-sensitive analysis only when an active claim references
  evidence from a discovery extractor. Reviewed/migrated evidence still has its
  own source contents checked. Discovery evidence still requires complete scope;
  newly introduced duplicate declarations remain untrusted.
- Keep SQLite formats, lifecycle transitions, graph checks and writer authority
  unchanged. No reinitialization, migration or candidate approval is required.

The shared Knowledge package also supplies Harness retrieval. Rebuilding the
repository distributions carries the correction into both consumers; previously
installed copies are not rewritten automatically.

## Regression coverage

tests/test_context_path_performance.py adds ten cases covering per-call metadata
work, missing targets below links, broken links, hardlinks and special objects,
fresh detection after a path becomes a link, Windows reparse attributes,
unchanged project partitioning, reviewed/empty/retired-only retrieval and
complete discovery analysis after a new ambiguity appears.

Local Python 3.12 regression execution:
- 249 tests: 238 passed, 11 existing native-Windows-only checks skipped.
- No failures or errors.
- Separate portable CLI/MCP and rename/reinstall checks: 5 passed, including
  unchanged project database bytes, preserved old installation and stable MCP
  command after upgrade.

These local results do not qualify native Windows. The repository's normal
installed Linux/Windows CI must validate the GitHub revision.

## Local before/after measurements

A synthetic local Linux tree contained 180 projects and 5,400 generated C# files.
Two runs per variant alternated before/after against the same project root and
canonical database. The reviewed case had 199 evidence-backed claims; the
discovered case used a small discovered dataset before adding the larger tree.
The request returned up to eight items within a 16,000-byte budget.

| Dataset | Before median | After median |
| --- | ---: | ---: |
| Reviewed claims | 24.725 s | 0.167 s |
| Discovery-backed claims, full analysis retained | 24.591 s | 0.916 s |

Both variants returned exactly equal context JSON, including source identity.
The canonical database bytes were unchanged. Raw samples are retained in
reports/KnowledgeContextPerformance/local/benchmark.json. The baseline used the
previous standalone 0.4.0rc4 implementation; the three affected core files matched
the pre-correction repository implementation.

These are synthetic Linux measurements, not Windows/IPM latency claims. Request
time on the actual affected checkout remains to be measured after updating.


Current audit-stage contracts: [AUDIT-STAGES-1-2.md](AUDIT-STAGES-1-2.md) covers source gaps, transfer/degraded recovery, bounded graph diagnostics and automatic P4 delivery.

## K08: native transport and measured bottlenecks

The native DSH `knowledge_context` read now takes a lightweight path through
the same readonly response contract, validation, primary-source binding,
ranking and byte limits as MCP. Other tools and inputs that require MCP
argument coercion keep the existing reference transport. The first context
request can carry the session rules in the same process without expanding
the tool response budget. In the original K08 implementation no cross-request trust cache was introduced:
candidate validation/digests are reused only for identical content within
the current SQL snapshot. Receipt and revision ownership checks remain active.

Set `profileReads: true` in the native plugin config to emit bounded numeric
timings. The diagnostic covers process/transport overhead, lock acquisition,
SQLite open and record loading, graph/receipt/ownership validation, Git
snapshot/evidence checks, ranking, assembly, serialization and bundled rules.
No source paths, task text, statements or identity values are logged.

Run the opt-in synthetic Git benchmark against the installed package:

```powershell
cd Knowledge
python tests/benchmark_reads.py --counts 100,1500,12500 --samples 30 --matrix
```

Use the trusted Knowledge virtual-environment Python. The matrix varies
history, file count and concurrent sessions separately. All measured
transport responses are compared with the verified reference response.
A cold process is a fresh interpreter, not an intentionally cold OS disk
cache; the original in-process measurement is diagnostic. The benchmark now also measures the
deployed persistent reader protocol separately.

Local Linux results (30 samples per route, synthetic primary Git source,
10 files, one session, no change history):

| Active claims | Reference MCP cold p95 | Native cold p95 | Native repeated in-process p95 |
| --- | ---: | ---: | ---: |
| 100 | 1,589 ms | 475 ms | 186 ms |
| 1,500 | 3,129 ms | 2,043 ms | 2,054 ms |

The 1,500-fact fixture contained exactly 1,500 imported claims and 1,500
evidence records (9.54 MB database). Median cold latency was 1,934 ms MCP
versus 1,296 ms native; p95 improved by about 35%. The 100-fact sample came
from an earlier local iteration of the same transport change. Runs share a
development machine and were not isolated from all test activity; they are
not a Windows SLA, nor a comparison with a different backend revision.

In the 1,500-fact native profile, median receipt/control validation was
985 ms, ranking 75 ms, record loading 79 ms and Git snapshot/evidence checks
44/5 ms. Eliminating MCP startup is useful, but a resident Python process
alone would not remove the dominant validation cost. Keep the 1-second
repeated-read goal open; the 12,500-fact case, remaining independent axes
and native Windows Desktop measurements still need qualification. Do not
relax evidence/receipt validation to reach the latency goal.


## K13–K16: verified resident reads and query-time freshness

### K13: authenticated cold-start read projection

The native managed worker opens a new readonly SQL transaction for every
request. The durable projection is a derived, disposable read model, not an
approval or authoritative knowledge store. It binds exact SQLite content,
the project/root, the current installed Python sources and schemas, and a
per-user HMAC key. A persisted project-local flag, timestamp, row count or
unsigned index is never accepted. The key and sealed JSON live outside the
repository in the current OS user's `~/.knowledge-read-cache-v1`. On POSIX
the directory/files must be private to the current user; on Windows the
user profile ACL is the boundary. An attacker running arbitrary code as
that same OS account can already modify the installation and is not isolated
by this cache. It is not a signature of business truth. No pickle or
executable serialization is used. At most 12 projects / 512 MiB are retained
after successful writes, subject to normal concurrent access; a single seal
is limited to 192 MiB.

A physical SHA-256 of the live SQL transaction is the common fast path.
If it differs, exact logical hashes over raw table cells and schema plus
SQLite integrity checking allow known telemetry-only changes. A separate
committed graph digest permits unrelated pending proposals and independently
validated operational controls to change without replaying the complete
receipt history. This proof is never used while a COMMITTED plan awaits
acknowledgment. Native Confluence bindings, archived revisions, candidate
templates, committed plans, receipts and owned queue rows remain bound.
Graph-only reuse rechecks all auxiliary control validators and reconstructs
primary scan/publication information; it cannot preserve stale diagnostics.
Current repository binding, tracked ref, scan policy and selected source
evidence are checked on every read. For large DBs (>192 MiB) or SQLite
builds without serialization, a bounded streaming logical digest (1 GiB
of logical cells) and SQLite integrity check avoid allocating the entire
image; oversized/unavailable/corrupt proof paths fail closed or perform
the original validation. All application/approval writes, exports,
recovery, explicit validate and ordinary non-native reads retain full checks.

Native init/update/automatic publication prime the projection at the end of
maintenance. Existing databases can be primed without importing anything:

```powershell
python -m knowledge.core.cli prime-context --root C:/Git/UMUH
```

A missing/invalid projection incurs one full validation and rebuild; data
changes affecting committed authority require normal validation again.
Deleting the host cache never deletes canonical data. The default resident
worker still idles out after 60 seconds; subsequent Python interpreters can
resume from the authenticated read model.

Reproduce the 30-sample benchmark (fresh interpreter per cold sample,
resident NDJSON worker for warm samples, exact equality with full MCP
reference, and no receipt-replay timing in either primed route):

```powershell
python tests/benchmark_reads.py --counts 100,1500,12500 --samples 30 --k13
```

Final local Linux run, 12,500 imported active claims, 10 generated C# files,
78,868,480-byte SQLite database, one session, 30 samples per path (warm OS
page cache, no parallel test run):

| Route | Median | p95 |
| --- | ---: | ---: |
| Fresh Python interpreter, sealed projection | 778.83 ms | 979.10 ms |
| Resident worker, repeated requests | 148.53 ms | 218.93 ms |

Initial seal construction took 8.325 s; the first request in the new worker
was 704.23 ms. All measured responses exactly matched the full MCP reference;
none of the measured paths replayed historical receipts. Earlier 30-sample
runs returned cold p95 877.95 ms and warm p95 273.46 ms. The 1 s cold and
200 ms repeated median targets are met; a strict 200 ms warm p95 target is
not yet qualified on this shared Linux host (whole-image digest dominates
outliers). These measurements do not establish native Windows performance,
latency after a committed graph change, or a bound for oversized databases.

K14: `diagnostics.excluded_reasons`, `excluded_statuses`, bounded source
references, unchecked diagnostic candidates and scan-wide pending counts
explain why a match was withheld. Counts cover only the checked shortlist
unless explicitly marked scan-wide. No missing result proves absence.

K15: current registered Confluence excerpts can be found through an inferred
search summary; `documented` returns the exact quote, source snapshot,
revision and freshness with `implementation_verified: false`. Summaries
never enter the confirmed-only claims list. A new registered version
invalidates superseded documentary proof; there is no live Confluence check.

K16: default 15-minute on-demand remote check before context, shared per root
and throttled both in DSH and durable check telemetry. The remote-tracking ref
only advances after binding/history validation. No checkout mutation or
general pending import. Failure preserves the verified local ref and
last-success timestamp; `/knowledge-status` reports the latest attempt.

## K40–K41: engineering reads and unchanged maintenance

Native DSH now admits an explicit allowlist of canonical readonly engineering
tools to the same validated snapshot mechanism as context (dictionary, gaps,
overlay, impact, symbols, tests, traceability, decisions, architecture,
runtime and claim/evidence lookup). Their argument validation and response
contract remain MCP-owned. Every request opens a new readonly SQL transaction
and checks live repository binding; no final response or Git/topology result is
cached. Context and engineering have distinct fixed-root worker lanes; busy
lanes fall back to their own managed one-shot process. At most four resident
workers are retained globally, with the existing idle, cancellation and timeout
boundaries. Instruction/capability requests remain on the ordinary transport.

The opt-in benchmark includes a populated dictionary, synthetic compiler graph,
single and four independent worker sessions, reference MCP equality,
p50/p95, transport overhead and Linux worker peak RSS. The full reference
run is deliberately expensive. The synthetic analyzer qualifies transport and
read-authority reuse, not real Roslyn execution.

```text
python tests/benchmark_k40_k41.py --facts 12500 --samples 30 --reference-samples 30 --reference-sessions 4 --sessions 4 --updates
```

For K41 the second unchanged update first verifies the authenticated full raw
storage digest, runtime release, repository binding and SQLite integrity; only
then skips physical selection/rewrite. Discovery, import and recovery always
run, and `--force-repack` bypasses the optimization. For details see
[KNOWLEDGE-STORAGE.md](KNOWLEDGE-STORAGE.md).
