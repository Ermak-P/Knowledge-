# Knowledge · K22–K28

These features complete the numbered audit roadmap. They keep existing
primary evidence, canonical claims and candidate approval separate from
temporary worktree observations, reported runtime measurements and eval
hypotheses. No new external service, embedding model, Git worktree or VSTest
dependency is required.

## K22 · Feature Branch Overlay

`knowledge_overlay` is a readonly, disposable view with four distinct layers:
local tracked default primary (e.g. origin/develop), committed HEAD, index
(staged), and unstaged/untracked working files. The response includes the
branch, both revisions, Git blob IDs, changed paths with per-layer status,
and the SHA-256 of eligible current bytes. The index snapshot includes the
mode, object ID and stage of each changed path (including conflict stages
and an empty list for staged deletions). A staged content change invalidates
the fingerprint even when the working file and change flags stay the same. The Git merge base distinguishes true feature commits from changes made only on primary since the fork; the head-vs-primary delta is reported separately. C# type names are lexical hints,
not Roslyn symbols. Renames appear as delete/add. No diff content or raw
configuration values are copied. Source exclusions, file size, path and
total read budgets apply. Symlinks/non-regular paths are rejected. The result
reports unexamined paths; the fingerprint describes only the observed subset.
Changes during the read cause a fail-closed response.

```text
/knowledge-overlay
```

```powershell
knowledge overlay --root C:\Git\UMUH --task LicenseType --max-items 30
```

Query again after edits, rebase, rollback, branch replacement, or a new turn.
There is nothing to delete or promote: the overlay is never saved as a
canonical claim or scan and never edits the repository. Primary claims
still describe primary. Use the existing committed working Roslyn index or
Serena/Roslyn MCP for semantic navigation instead of treating lexical hints
as compiler observations.

## K23 · Role-specific context and delta

The existing `knowledge_context` accepts optional:

- `role`: planning, coding, verification, reviewing, discovery. Each role
  selects a bounded item/byte budget and a small ranking preference for
  relevant claim types. Exact ID/hints, evidence, dependency closure and
  confidence policy remain stronger than the role preference.
- `use_dictionary`: expand exact reviewed unambiguous aliases to canonical
  project names (false by default, to preserve existing retrieval behavior).
- `known`: object mapping a previously returned claim ID to its exact
  `context_delivery.fingerprints` hash. Set `known: {}` on the first
  request to obtain the manifest. Reuse an ID/hash only if the corresponding
  full claim **and evidence** are still accessible in the same agent's
  history. Do not retain client fingerprints across compaction without the
  actual records.

Example tool args:
```json
{"task":"Проанализировать тип лицензии","role":"planning","use_dictionary":true,"known":{}}
```

Every subsequent call revalidates the current source, scope, status and
closure. Confirmed and identical current claim/evidence pairs may be
represented by ID/revision/fingerprint under `context_delivery.unchanged`;
changed records remain full. Conflicts and unconfirmed records are never
elided. `not_returned` does not mean retired. If the manifest cannot fit,
the original full non-delta response is returned instead, preserving the role
ranking and dictionary expansion. No server-side session
fingerprint cache is trusted across a workspace switch.

Native DSH no longer copies normal synchronous tool results into every
system prompt. It emits a reference plus the existing applicable user rules.
The owning agent can use the actual previous tool result; another agent
must make its own read. Async background update results that have no
committed full tool result are still delivered in full to the owner.
`/knowledge-status` reports the latest Context Delivery full vs delivered
UTF-8 bytes when this optimization is used. This is measured message size,
not end-to-end tokenizer savings. The audit's 40–60% goal remains a
hypothesis until representative DSH runs are measured.

## K24 · Domain dictionary

`knowledge_dictionary` returns term records and provenance. A term has a
stable ID, immutable revisions, canonical name, aliases, definition, source,
optional reviewed claim/symbol/source targets and status. An explicit
maintainer can create or revise a term:

```text
/knowledge-term {"id":"license-type","expected_revision":0,"data":{"canonical":"LicenseType","aliases":["Тип лицензии"],"definition":"Reviewed project terminology","source":{"kind":"user","reference":"Maintainer terminology review"},"targets":[],"status":"active"}}
```

Or write the same JSON with `"action":"term"` and run
`knowledge engineering-manage --root PROJECT --input term.json`.
Sources may also be exact current registered Confluence text, canonical
claim or Git source line (see K20 endpoints). Targets can link to actual
symbols, claims and source. Proposed, retired, stale and ambiguous
mappings do not expand search. Duplicate aliases across active terms are
reported for human review, never arbitrarily selected. The dictionary is
project-local, so IPM and UMUH can use different interpretations.

## K25 · Evaluation

Supply a small, **human-reviewed** corpus of tasks, expected claim IDs,
required IDs and forbidden (stale/unconfirmed/incorrect) IDs. CLI:
```powershell
knowledge evaluate --root C:\Git\UMUH --input C:\Temp\knowledge-eval.json
```

Example input (replace placeholders by real IDs):
```json
{
  "repeats": 3,
  "cases": [
    {"id":"license-rule","task":"Тип лицензии","expected":["actual.claim.id"],"required":["actual.claim.id"],"forbidden":["obsolete.claim.id"]}
  ],
  "paired_runs": [
    {
      "id":"license-rule",
      "model":"local-model",
      "revision":"<exact Git SHA>",
      "with_knowledge":{"success":true,"tokens":1250,"elapsed_ms":8000},
      "without_knowledge":{"success":true,"tokens":2000,"elapsed_ms":13000}
    }
  ]
}
```

The example paired run numbers are illustrative, not measurements.
`/knowledge-evaluate` accepts the same JSON directly. `paired_runs` is
optional; fill it from controlled DSH trials with the same task, model and
revision, one Knowledge-enabled and one disabled. It compares reported
success, tokens and wall time; does not launch a model or invent a baseline. Each pair must have the exact
primary revision under evaluation; mismatches are rejected. The output
identifies the revision and models in the operator-reported comparison.
Retrieval metrics use the default 16,000-byte, ten-item primary context
profile (shown in `retrieval_profile`); they do not measure model token use,
role-specific context, or end-to-end session latency.
Use separate sessions with matching instructions and the same project state.

The report includes the corpus fingerprint, first/run latency and repeated
p95, Recall@5/10, missed required claims, unsafe delivered IDs and estimated
irrelevant claim/evidence token fraction. Gates: Recall@5 >= 90%, Recall@10
>= 95%, zero unsafe current facts, irrelevant context <= 20%, repeated
p95 <= 1000 ms, no missing required ID. Counts are based on the provided
ground truth; no production-quality assertion from synthetic data.

## K26 · Architecture Map

`knowledge_architecture` groups verified Roslyn declarations by project and
cross-project compiler relations (project references, calls, references,
inheritance, implementations, DI). Includes source anchors, content hashes,
revision and relation counts; select solution/configuration/target/scope.
Map is returned as structured JSON suitable for a graph view. Use
`/knowledge-architecture` or
`knowledge architecture --root PROJECT --solution Product.slnx`.
Missing or stale semantic graph is a diagnostic, not a guessed map.
Dynamic behavior, external components and runtime dependency paths remain
unproven; use K27 runtime evidence separately.

## K27 · Runtime Knowledge

Export trusted monitoring aggregates from the existing Grafana/monitoring
workflow into a normalized bounded JSON artifact. No credentials, full
logs, raw traces, personal payloads, or URLs containing tokens. The
importer hashes exact local artifact bytes and stores immutable,
idempotent observations with the deployment's exact Git revision,
environment, time window, metric/unit/aggregation/sample count and reviewed
optional implementation/claim links.

Example normalized artifact:
```json
{
  "revision":"<exact deployed Git SHA>",
  "environment":"test",
  "window_start":"2026-12-25T10:00:00+00:00",
  "window_end":"2026-12-25T11:00:00+00:00",
  "source_system":"Grafana",
  "query_reference":"dashboard/request-duration",
  "measurements":[{"metric":"request_duration","aggregation":"p95","value":53.1,"unit":"ms","sample_count":100}],
  "targets":[]
}
```

```powershell
knowledge runtime-import --root C:\Git\UMUH --input C:\Temp\monitoring.json
knowledge runtime-knowledge --root C:\Git\UMUH --task request_duration
```

`/knowledge-runtime-import {"path":"C:/Temp/monitoring.json"}` is the DSH
equivalent. `/knowledge-runtime-record` accepts explicit reviewed
`{id,expected_revision:0,data}` with an operator-provided artifact_hash
if the normalized artifact is managed elsewhere. For provenance choose
import over manual record. Read using `knowledge_runtime`. The stored
artifact hash proves which imported bytes were used, **not** that the
monitor reported truth, that the deployment metadata is correct, or that
a code path caused a metric. The system never fetches live monitoring data
or claims observations from another revision are current.

## K28 · Knowledge Gaps

`/knowledge-gaps` (or readonly `knowledge_gaps`) delivers a bounded
prioritized inventory, grouped by gap type:

- absent/stale/partial compiler graph and unresolved external calls;
- unconfirmed claims, stale evidence and reviewed contradictory links;
- Confluence pages requiring analysis/review, current requirements without
  reviewed implementation or NUnit links;
- absent NUnit execution observations for the selected build scope;
- missing vocabulary and runtime observations.

Freshness checks of canonical confirmed claims are bounded (up to 128
confirmed active claims per inventory); the report exposes unchecked counts.
Query by exact ID to prioritize a claim's freshness check. Gap type and
reason filters are applied to the generated diagnostics, and reaching the
freshness budget sets `partial=true` even if the filtered result is empty.
Scoped link coverage uses only the requested solution/configuration/target
(or the uniquely selected graph's solution); source-line links remain
scope-independent. Current non-passing linked NUnit execution observations
in the requested scope are explicit review gaps. Missing
reviewed evidence never proves missing implementation or safety of a
change. Nothing is automatically approved or retired. Existing
`/knowledge-update` remains the only normal approved candidate import path.

## Storage and acceptance

Term and runtime records join the existing versioned engineering metadata,
validation, status, export, backup and GC contract; they do not introduce a
second independent canonical database. Runtime observations are immutable.
Referenced Confluence snapshots are retained even for historical terms.
Identity migration keeps engineering history as archive-only. The readonly
MCP catalog has five new tools, and DSH commands for explicit actions.

The test fixtures simulate an isolated Git project and a semantic graph;
paired runs and monitoring values in tests are synthetic. CI separately
qualifies actual SDK Roslyn on Windows/Linux. Run the new functional
tests on real repositories and collect actual DSH eval pairs before
claiming the target token/latency/quality improvements.

## K37–K39 · Complete diagnostics, bounded worktree reads, role delivery

### Gap continuation

A single report checks at most 128 active confirmed claims. The first batch
also contains the non-confirmed claims and inventory-wide diagnostics. In
each batch, `checked_claims`, `unchecked_claims`, `total_confirmed_claims`,
`claim_offset` and `next_claim_offset` track the freshness traversal; they are
not counts of returned findings. `found_count`, `returned_count`,
`remaining_gap_count` and `gap_offset` describe this batch's findings.

- Follow `details_cursor` to retrieve more findings **from the same batch**.
  If no finding fits the byte budget, increase the budget first.
- Follow `next_cursor` to reach the next 128 claims. Finish both streams to
  inspect every finding; an empty filtered batch is not proof of absence.
- Pass the same query, configuration, target and solution. Cursors bind
  repository/store identity, logical database contents, runtime release,
  primary revision and source state. A stale cursor requires restarting
  without a cursor. Offsets are advisory, never durable evidence or receipts.

```powershell
knowledge gaps --root C:\Git\UMUH
knowledge gaps --root C:\Git\UMUH --cursor <cursor-from-previous-response>
```

DSH: `/knowledge-gaps` then `/knowledge-gaps <cursor>`; for filtered requests
use `knowledge_gaps` with the same arguments and the returned cursor.

Confluence review is based on certified coverage of the current content and
completed checkpoints, not the last displayed processing status. Pending
candidates, incomplete outboxes and failed verification remain visible,
including after an UNCHANGED observation. Retired/proposed/stale dictionary
entries do not satisfy the usable-vocabulary check.

### Overlay

Separate 8 MiB budgets apply to reading worktree bytes and verifying observed
bytes again. A budget-skipped file is not reopened; a changed or deleted
observed file invalidates the response. `read_bytes`, `verification_read_bytes`
and `budget_skipped_count` expose actual accounting. Committed blob IDs are
retrieved in bounded literal-path Git batches; no worktree bytes are promoted
to primary authority.

### Role delivery

Supported roles: planning, testing, coding, refactoring, verification,
reviewing and discovery. Testing favors business rules and technical facts
(12 items / 18,000 bytes); Refactoring favors architecture and technical facts
(10 items / 16,000 bytes). Use the same role across a delta request; only pass
known fingerprints when the exact earlier claim and evidence are still
available. After compaction or a new session, re-request full context or
retrieve claim/evidence by ID. Static evidence never proves RED or GREEN.

Explicit direct instructions and user-attested scoped architecture decisions
compete for a bounded six-item/3,000-byte rules list. Newer overlapping direct
instructions have priority. `rules_diagnostics` in standalone DSH and
`projectInstructionsDiagnostics` in Harness identify omitted applicable
decisions and potentially overlapping instructions. Inspect omitted decisions
using `knowledge_decisions`; overlapping scope is not a proven contradiction.
The current direct request remains authoritative. The diagnostic payload is
separate from the rules budget and does not grant tool authority.

Reproduce with `python -m unittest discover -s tests`, `npm test` in dsh,
and `python tests/benchmark_k37_k39.py` (with src and tests on PYTHONPATH).
