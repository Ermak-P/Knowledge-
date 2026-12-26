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

The native managed worker holds only project-local in-memory read views. A fresh
readonly SQL transaction is opened for each request. The SHA-256 of the exact
serialized database in that transaction, package schema bytes, root and project
identity bind reused structural validation and lexical postings. Changes to
the image discard the cached views; databases over 192 MiB, unsupported
serialization, or non-native requests retain the full validation path.
The worker never caches the result of live Git/source freshness checks.
There is no persisted trusted flag or schema/receipt migration.
Writes, maintenance, recovery and explicit validation keep full checks.

The benchmark reports the first worker read and warm median/p95 separately.
After caching the exact-snapshot identity scope as well as validated records,
the exploratory synthetic Linux in-process measurements were:

| Active claims | First read | Warm median (5 reads) | Warm range |
| --- | ---: | ---: | ---: |
| 1,500 | 604 ms | 33 ms | 30–39 ms |
| 12,500 | 7,162 ms | 172 ms | 165–222 ms |

All six responses for each fixture were identical. The roughly 5.8 s
receipt/control phase was absent from warm reads. These are exploratory
samples without process startup, not a 30-sample p95 or a Windows/IPM
measurement. The 1 s cold goal remains unmet and the 200 ms warm goal is
not guaranteed: exact DB hashing and Git proof remain on the critical path. A new database image incurs cold
validation again. The worker's default idle lifetime is 60 s.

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
