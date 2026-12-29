# K42–K44: large stores, semantic scope and controlled DSH qualification

## K42 — bounded storage reads and historical record capacity

For an owned canonical SQLite rollback-journal read transaction, stores from
128 MiB to 8 GiB may be fingerprinted with a streaming SHA-256 of **every byte**.
The transaction must already hold its read lock, the opened file must agree with
the pre-connection identity, and file identity/size/times are checked before and
after reading and before releasing the transaction. Timestamps are race guards,
not validation or cache authority. WAL, journals, unsupported file identity
and other ineligible cases retain the connection-owned fallback. Corruption
still invalidates the sealed cache. Do not modify SQLite files outside SQLite. Native Windows path and open-file identity checks use the same Win32 handle information API, rather than comparing Windows CRT fd stat with path stat. This also corrects the overlay read guard.
The streaming check remains linear in physical file size: it is not a promise
of constant query latency or of reduced database disk size.

Synthetic Linux qualification, same fixture and JSON result hash on both
routes, first request after fixture creation, then three resident reads
(no artificial OS cache flush):

| SQLite MiB | Old first ms | Stream first ms | Old median ms | Stream median ms | Old peak RSS MiB | Stream peak RSS MiB |
|---:|---:|---:|---:|---:|---:|---:|
| 128 | 1076.62 | 430.69 | 218.33 | 114.82 | 423.1 | 204.4 |
| 192 | 550.93 | 616.39 | 204.04 | 161.94 | 273.7 | 273.5 |
| 256 | 711.76 | 862.68 | 279.19 | 202.01 | 278.5 | 276.3 |
| 750 | 1614.34 | 2001.84 | 790.79 | 565.44 | 278.5 | 276.3 |

The old route is the same release with the streaming route disabled; this
isolates the change rather than comparing two different retrieval pipelines.
Fixture: 376 queue rows (256 pending), five plans (two prepared), three scans,
and 8–51 document snapshots. Most of the bulk is document text, not a copy of
an IPM queue with 112k entries. First-request latency regressed at 192–750 MiB
in this run; 750 MiB resident latency improved by 28.5%. Benchmark runs
are controlled synthetic measurements, not production SLOs.

Engineering records retain active/latest revisions in the live namespace and
superseded immutable revisions in a canonical archive namespace. All readers,
exports, validation, trace and source-retention checks still see both; archive
is **not deletion** or an independent backup. A mutable record must retain a
live latest revision. The caps are 5,000 live rows/64 MiB, 50,000 archive
rows/256 MiB, with up to 256 live rows and 8 MiB reserved for terminal
transitions. Capacity is observational and exposed by kind in
`/knowledge-status` -> `engineering.capacity`; warnings at 80% and at the
reserve boundary. Status does not attest integrity; validate independently.

Use `/knowledge-engineering-archive` to move superseded historical revisions,
or `/knowledge-engineering-archive {"observations_before":"2026-01-01"}` to
also move older immutable NUnit and runtime observations (UTC date, exclusive).
CLI equivalent:

```powershell
'{}' | python -m knowledge.core.cli engineering-archive --root C:/Git/UMUH
python -m knowledge.core.cli validate --root C:/Git/UMUH
```

The move is one transaction, checks the logical record inventory before and
after, preserves the original value and ID, and stops at capacity. No
automatic deletion. Archive requires the upgraded reader and writer;
back up before rollout and do not mix with older Knowledge installations.
At 4,500 synthetic valid decision revisions, 3,000 archived in 404 ms;
live rows 4,500 -> 1,500, history identical, status median 6.01 -> 5.31 ms.
Full-history median 156.59 -> 162.34 ms: archival frees live quota, it does
not make every historical operation faster or shrink SQLite on its own.

## K43 — MSBuild target and graph selection

Evaluated mode now evaluates the outer project without a forced
`TargetFramework` and reads the imported `TargetFrameworks` or
`TargetFramework` property. Only an independently declared target may then
be evaluated with the scoped global property. A missing target is a coverage
gap, not evidence that a project builds. The existing trusted clean checkout
requirement remains; no MSBuild targets or restore are performed by Knowledge.

Graph publication keys include the evaluated flag. Per solution, evaluated is
preferred even if partial so a pilot does not conceal the evaluated gaps.
Within one mode, complete/newer results take precedence. Symbols, impact,
tests and architecture report the mode and selection reason. Old graphs
remain readable; rebuild both modes if the old single-key graph had been
overwritten. Cache reuse requires the SHA-256 of the exact sidecar snapshot
and the same canonical source/configuration/target/solution scope. It keeps
a verified graph plus exact-match lookup index, not a trusted SQL index.
The sidecar is fully checked again on any changed byte; cache is bounded to
one scope per worker and sidecars up to 64 MiB. Returned evidence is still
validated against immutable Git sources.

Synthetic 10,008-symbol sealed graph: median of five exact lookups
348.05 ms uncached vs 39.66 ms after verified reuse, identical responses.
Tampering at an unrelated node invalidates reuse. The .NET CI fixture
checks imported multitargeting, an undeclared TFM and conditional references.
Actual IPM/UMUH graph shape and timings require their clean solutions.

## K44 — DSH access, timings and paired experiments

### Permissions and maintenance

Harness `readOnlyTools` is an explicit array of exact tool names, default
empty. Never allow an entire MCP prefix. Audit each tool and role.

- Pure retrieval: `mcp__knowledge__knowledge_get_claim`,
  `mcp__knowledge__knowledge_get_evidence`, `mcp__knowledge__knowledge_instructions`,
  `mcp__knowledge__knowledge_capabilities`, `mcp__knowledge__knowledge_impact`,
  `mcp__knowledge__knowledge_tests`, `mcp__knowledge__knowledge_traceability`,
  `mcp__knowledge__knowledge_decisions`, `mcp__knowledge__knowledge_overlay`,
  `mcp__knowledge__knowledge_dictionary`, `mcp__knowledge__knowledge_architecture`,
  `mcp__knowledge__knowledge_runtime`, `mcp__knowledge__knowledge_gaps`.
- `mcp__knowledge__knowledge_context` is retrieval with an optional
  plugin-owned refresh/import controlled by `autoUpdateOnStale`. With this
  enabled it is not physically read-only; refresh ownership binds to the
  root turn and the exact verified scan, not an arbitrary child proposal.
  Disable automatic refresh and initialize/update explicitly for strictly
  read-only qualification. Do not grant role permission for maintenance CLI
  commands or additional maintainer tools merely because context is allowed.
- `mcp__knowledge__knowledge_symbols` may persist a live navigation
  observation when `semanticMcp` is enabled. Disable that option for
  read-only use and controlled evaluation.
- `mcp__knowledge__knowledge_confluence` collects snapshots/candidates;
  never include it in a read-only role allowlist. Explicit maintainer commands
  own application, archive, and maintenance. Review remains explicit.

The plugin queues up to four deferred requests per agent/session, keyed by
request ID separately from shared maintenance operation ID. Results are
delivered to the requesting agent only. A root switch, aborted turn, or
disposal cancels owned work; a single subscriber cancellation need not abort
other subscribers. If no live destination or capacity is available, wait
synchronously instead of dropping an answer. System-prompt references do
not authorize using evidence erased by compaction.

`/knowledge-status` host phase report includes `Turn Timing`:
first model stream start, first actual Knowledge tool call, first text,
turn-stopping boundary, final elapsed time, number of Knowledge calls,
model message counts, provider-reported input/output tokens and
`usage_complete`. Values ending in `_ms` are relative to turn start;
`elapsedMs` is final elapsed. Remote Check and other phase elapsed times
are separate; use those to diagnose Git and the stop-to-end interval
to diagnose learning. No provider usage means unknown, not zero actual
tokens. Root session counters are not a complete multi-agent run total.
Do not sum overlapping phase durations as if sequential. Greetings need
neither Git nor Python maintenance; Confluence durable work remains
bounded/observable and runs at stop when required.

### Four-profile experiment

Prepare a reviewed local corpus of ~20 tasks **per project** in IPM and UMUH;
include unique/ambiguous symbols, disabled services, TFM conditions, stale
Confluence, NUnit failures and correct no-answer cases. Record expected
and forbidden claim IDs and exact source proof, independently review task
acceptance and host RED/GREEN receipts. Example negative retrieval case:
`{"id":"known-absent","task":"A deliberately nonexistent project fact","expected":[],"expect_empty":true}`.
A correct empty answer has no claims or documented excerpts. Empty cases
are excluded from recall; their separate gate requires all to be correct.

Prepare a fixed clean primary snapshot and four separate, otherwise identical
DSH configurations. For every enabled profile set
`semanticLearning: false`, `autoUpdateOnStale: false`,
`semanticMcp: false`, and use `evaluationProfile`:

| Profile | Configuration |
|---|---|
| disabled | Disable Knowledge plugin and standalone MCP; remove Knowledge activation guidance from Harness for this baseline. |
| full | `full`: context without known fingerprints or dictionary; graph tools absent. |
| delta | `delta`: known evidence allowed; no dictionary/graph tools. |
| delta-graph | `delta-graph`: delta plus verified graph and dictionary if needed. |

The previous role-dependent profiles are retired: historical role-delta and role-delta-graph experiments must be rerun with the new role-independent contract, not mixed with new results.

Keep code/navigation/test tools and Harness TDD configuration identical,
same model version, quantization, reasoning, context, sampler, prompt,
input tree, starting database snapshot and cache policy. Reset to the same
input tree between sessions (no worktree required). Counterbalance order
and keep separate groups for each Qwen and DeepSeek model/settings hash and
repeat. Do not issue mutating Knowledge commands in the experiment.
Use actual provider token counters, including cached prompt tokens and all
participating agent sessions; if unavailable set `usage_complete:false`.
Export DSH timings, Knowledge calls, retries, independently verified host
RED/GREEN, acceptance and incorrect-inference counts. The evaluator parses
up to 400 run rows with unique session IDs, grouped by case/model/settings
hash/tree/repeat; incomplete groups do not become successful pairs.

Each `experiment_runs` entry requires:

- `id`, `model`, `revision`, `settings_hash` and `input_tree_hash`
  (the latter two lowercase SHA-256), `repeat` (integer), `profile`,
  `session_id` (unique ID), `success`, `usage_complete`.
- `red`, `green`: `verified`, `failed`, or `not-applicable`.
- Nonnegative integer `input_tokens`, `output_tokens`, `elapsed_ms`,
  `incorrect_inferences`, `knowledge_calls`, `retries`.
- Nullable integer timings `first_model_ms`, `first_knowledge_ms`,
  `first_text_ms`, `git_ms`, `stopping_ms` (within elapsed time).
  Disabled may have no Knowledge calls/timing.

Save reviewed inputs as JSON with `cases`, `repeats`, `experiment_runs`.
Use `python -m knowledge.core.cli evaluate --root C:/Git/UMUH --input eval.json`
or `/knowledge-evaluate` with that JSON (1 MiB request budget).
`dsh_experiment` reports matched groups, missing cases/profiles/accounting,
token/time reductions separately by model/settings, lost baseline successes,
new wrong inferences and lost verified host checks. A reduction with worse
quality is not a successful qualification. K25 retrieval gates remain
Recall@5 >= .90, Recall@10 >= .95, no unsafe-current fact, at most .20
irrelevant context fraction. JSON size and estimated tokens are diagnostics,
not measured model savings.

The environment used for this change has no access to the user's IPM/UMUH
checkouts, local Qwen/DeepSeek servers or production Confluence content.
Native DSH scripted adapter tests verify overlap, cancellation, profile
catalogs and timing, not real-model effectiveness. **Real paired model
qualification remains an operator-side task.**

## Reproduce synthetic checks

From Knowledge, with installed package and Node dependencies:

```bash
PYTHONPATH=src:tests python -m unittest discover -s tests -v
PYTHONPATH=src:tests python tests/benchmark_k42_k44.py --sizes 128 192 256 750
PYTHONPATH=src:tests python tests/benchmark_engineering_k42_k43.py
cd dsh && npm test
```
