# Retrieval quality: R01–R03

Scope: current SQL Server v9 runtime (baseline source commit
`dcd08c09d8dbae845cdedf9369b90ff16af6abaa`). No new SQL schema, index,
external embedding service, ranking algorithm, or changes to init/update.
This is the measurement stage, **not an improvement claim**.

## Inventory

| Read action | Existing candidate selection / authority |
|---|---|
| context | claim term overlap, exact evidence paths, optional reviewed alias expansion; SQL cap 250; domain score + item/byte budget; only verified claims marked confirmed; lexical fallback on no match |
| source_context | bounded source term overlap; source observation, not compiler proof; its current API has max_items, not a byte cap |
| symbols / impact / tests | exact Roslyn names and existing bounded, scope-filtered graph traversal; offline static evidence |
| architecture | current scoped graph summary, bounded components/edges |
| document_search | title + body term overlap; registered document text, not implementation proof |
| decisions / traceability / dictionary / runtime / test_runs | engineering term index, existing source/endpoint state and operator provenance |

`indexes.py`, `domain.py`, `mssql.py`, `semantic.py`, `documents.py`,
`engineering.py` and `dsh/read-tools.json` are the active implementations.
The earlier SQLite design notes are historical. The evaluation runner uses
the existing read API, not an independent search implementation.

## R01: gold dataset

Generate a **blank, deliberately invalid until completed** local template
with 100 IDs, 50 IPM + 50 UMUH, 60 development + 40 holdout, stratified by
exact, architecture, business, test-impact, multi-source and negative:

```powershell
$env:PYTHONPATH = "src"
python tests/benchmark_retrieval_quality.py template C:/Private/knowledge-gold.json
```

Everything private (gold, roots, reports, model receipts) stays outside the Git
repository. Set each project commit (40 lowercase hex), captured
`source_identity` (64 lowercase hex from source_status), TFM/configuration.
Each case contains a human-reviewed question, family (same intent = same
family), split, project/scope, read action, explicit request limits, expected
fact IDs, answerability, required evidence groups, and optional useful
evidence keys. A required group is **OR** within the list and **AND** between
groups. Negative cases have no required groups/fact IDs. They are not automatic
refusals; grade the agent's answer separately.

Populate the independent catalog by inspecting actual source and authorized
exact read results, NOT by assuming the top search result is correct. Example
structure (ellipses must be replaced with actual values):

```json
{
  "project": "IPM",
  "commit": "<40 hex>",
  "kind": "source",
  "authority": "lexical-source",
  "locator": {"path":"Core/Service.cs","line":42,"content_hash":"<SHA256 of committed file bytes>"}
}
```

Other allowed kinds:
- claim: `confirmed-claim` or `advisory-claim`
- evidence: `active-evidence` (active evidence is not automatically proof of truth)
- symbol, relationship, di, component: `offline-roslyn-pilot` or `offline-roslyn-evaluated`
- document: `registered-document-text` (a currently available document search hit)
- engineering: `engineering-record` (the returned object, including its current/origin/authority fields)

For record locators use `{"digest":"<SHA256 of canonical JSON of exact returned object>"}`;
claim/evidence/document additionally require `id` (for document, metadata.identity).
Use `knowledge.shared.util.digest(value)` to compute exact hashes. For claim
gold, hash the effective delivered claim, not the raw historical stored
status. For documents hash the returned `{"metadata": ..., "state": "available"}`.
The actual runtime never grants authority based on a benchmark label.
The validator rejects malformed locators, scope drift, duplicated cases,
normalized questions, overlapping families, references or expected facts
across splits, foreign-project references, and inconsistent group structure.
The local preflight independently verifies Git locators byte-for-byte, exact
claim/evidence/document records through lookup, and captured snapshot identity.
There is no generic exact Roslyn/engineering lookup for every object; those
gold digests must be manually reviewed. During scoring they match only the
delivered object and authority, not a fuzzy ID.

`request` contains only actual retrieval inputs (no gold identities/groups or
cache claims). For context/source_context/document_search the question is
the task; for other reads it becomes query unless a legitimate user-query
override is supplied. The operator owns the dataset and must not reuse
holdout as a tuning set; the validator checks duplicate questions and family/
reference/fact overlap, not arbitrary semantic paraphrases. Only dev gold
locators are looked up when running dev; the structural validator sees split
metadata to detect overlap. Keep holdout access under the evaluator's control.

```powershell
python tests/benchmark_retrieval_quality.py validate C:/Private/knowledge-gold.json
```

## R02: runner

### Synthetic assembly pilot (no SQL / no LLM)

```powershell
python tests/benchmark_retrieval_quality.py run --synthetic --split all --workers 1,5,10,20 --server-build local-r01-r03 --output C:/Private/assembly-pilot.json
```

32 questions across two invented projects, using the real `domain.context`
final-stage implementation and explicit item/byte-limit failures. The
synthetic 'holdout' is visible fixture data, not a production holdout.
It cannot measure SQL candidate recall, SQL performance, actual source
indexing, Roslyn retrieval, or model correctness; these are null/unqualified.

### Authorized real SQL or HTTP read-only benchmark

Prepare a quiescent isolated test/restored DB, current source indexes and
a completed reviewed dataset. Make a private roots JSON mapping project names to
trusted local Git checkout roots. Set the normal per-project API tokens via
`KNOWLEDGE_QUALITY_TOKENS` (JSON mapping) or `KNOWLEDGE_TOKEN` (one token if
authorized for both projects); use read-only SQL credentials in addition
for direct SQL. Existing source revision/generation must remain fixed; the
runner checks before/after each profile, rejects drift and never initializes,
refreshes, provisions or changes SQL data. A quiescent test DB is necessary
because not every independent document/runtime publication shares the claim
generation counter. Do not run sustained load on a production database.

```powershell
$env:KNOWLEDGE_QUALITY_MSSQL = "<read-only test DSN>"
python tests/benchmark_retrieval_quality.py run --sql --dataset C:/Private/knowledge-gold.json --roots C:/Private/roots.json --split dev --workers 1,5,10,20 --server-build "actual-commit-sha" --output C:/Private/dev-baseline.json
```

Alternatively use `--url https://localhost:8765` (the server base URL, no
`/v1/rpc` suffix) instead of `--sql`. Only HTTPS or HTTP on loopback; no
redirects. The same read RPC and authorization run. RPC cannot read candidate
payloads before packing, so Candidate/Ranked Evidence Recall are null over
HTTP or for non-context actions. Direct SQL instruments the existing request
process with a private ContextVar; no candidate IDs are exported by RPC.

- `retrieval-only` (default): real read, no model prompt, profile candidate
  and ranked evidence where locally observable, score delivered content.
- `delivery-only`: opt into wire stage counts for context; compare this mode
  only with the same mode, since diagnostics may add response bytes and a
  strict/no-match authority probe.
- `end-to-end --grades <private-reviewed-receipts.json>`: score externally
  executed DSH/model responses (not an autonomous agent runner). Receipts must
  contain `model_config` and one row per case with case_id, matching
  delivery_digest and output_digest from its retrieval run, facts_correct
  (expected fact IDs actually present/correct), contradiction_free, grounded,
  refused, prompt_tokens, total_tokens, total_duration_ms. Run the fixed model
  configuration yourself and review actual output. No LLM judge is assumed
  trustworthy; generation is outside this runner. A complete delivery followed
  by an incorrect answer is classified as downstream failure, not proof the
  agent intentionally ignored evidence.
- `--split holdout --confirm-holdout`: sealed final run only. Real `all`
  is rejected. Exclusive output-file creation prevents accidental replacement.
- `--repeat 3 --min-samples 100`: at least three repeated passes by default
  and at least 100 requests per profile, 1/5/10/20 thread options. First pass
  and subsequent warm pass latencies reported separately. First pass is not
  true cold DB/OS cache: fresh-process/storage cold measurements require
  separate controlled runs. SQL execute timings include driver/network
  effects and exclude result iteration; they are not SQL CPU/IO. Use existing
  diagnostics/Query Store and scale benchmark for database IO qualification.
- The report lists response-byte cap violations (except current source_context
  API, which has no byte limit), wrong-snapshot/stale-authority flags and
  known foreign-exclusive fingerprint sentinels. These are not a proof of
  complete isolation; rely on actual SQL authorization tests for this.
- Candidate/Ranked/Delivered Evidence Recall use required groups per question,
  CER tests all groups, Hit@1/5/10 and MRR operate on the ordered distinct
  delivered locator units (claim followed by linked evidence), precision is
  against the expert's labelled required/useful units. Unlabelled units can
  be useful, so interpret precision as a labelled proxy. Report per project,
  category, and multi-source; negative retrieval-empty is not refusal accuracy.
  Model/usage metrics stay null without reviewed receipts.
- Reports contain aggregate timings, opaque digests, stage counts and
  operator-defined case/project IDs, no question, answer, record body, raw API tokens
  or credentials. Numeric model token usage is allowed. Reports are local and must not be published by default.

```powershell
python tests/benchmark_retrieval_quality.py compare C:/Private/dev-baseline.json C:/Private/dev-variant.json C:/Private/dev-ab.json
```

Paired differences, improved/regressed case IDs, deterministic bootstrap CI,
exact paired sign test, and warm P95 comparison. Same dataset, split, requests,
transport, mode, workload, model config, snapshot/generation required. A
small/unstable result is not proof; do not choose a ranker on holdout. The
runner does not automatically declare the +10 pp CER / +5 pp accuracy /
−15% tokens / P95 ≤ +10% targets achieved.

## R03: query-specific diagnostics

Optional context arguments:

```json
{"task":"example", "retrieval_diagnostics":true, "expected_source_revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
```

`retrieval_diagnostics` is an explicit opt-in and does not change ranking,
selection, returned status, item limits or existing byte cap. If the diagnostic
block does not fit, omit it instead of displacing evidence. No candidate payload
is exposed. The revision is an optional diagnostic comparison with the
captured ref, not permission to promote or change authority.

The returned `retrieval_diagnostics.counts` may include:
- SQL candidate count, no SQL candidate, candidate cap reached (possible
  truncation, not proof of more candidates); strict authority filter active;
  missing authority scope; for strict no-match with captured scope, an
  explicitly requested bounded probe indicates whether advisory matches
  existed. No extra probe on default reads.
- Materialized and ranked claims, missing/inactive proof references, authority filtered/
  downgraded, no ranked claims, expected revision mismatch/source unavailable.
- Item and byte limit skips, selected and delivered claims/evidence, exact delta
  reuse, fallback skipped due to claim match, fallback candidates, fallback
  byte limit and response budget exhaustion.

The flags describe observable stages only. A no-match does not prove a fact
absent, and an unavailable/stale index cannot establish live worktree truth.
Candidate cap/item cap are limits, not permission to bypass trust. No known
mandatory group list is injected into production context: group completeness
is offline evaluation against human-reviewed gold.

## Verification

```powershell
python -m unittest discover -s tests -p "test_server*.py" -v
cd dsh
npm test
```

Run SQL tests with the existing disposable `KNOWLEDGE_TEST_MSSQL`.
The new integration test verifies real candidate trace, default payload
compatibility and strict unavailable-scope diagnostics. The existing isolation,
source-refresh and bootstrap tests remain mandatory. Real MSSQL and Roslyn
qualification and reviewed IPM/UMUH gold + fixed-model DSH measurements remain
separate prerequisites before R04 onward; synthetic testing is not a
substitute. No benchmark increases trust or rewrites canonical data.

## Real SQL integration quality pilot

The `Knowledge` CI workflow's full MSSQL profile now runs
`tests/benchmark_retrieval_quality_mssql.py` against a separate, empty
`KnowledgeQualityTest` database. It captures two invented Git projects,
publishes independently seeded and source-reviewed claims, binds gold via exact
lookups, and benchmarks the production SQL read pipeline (512 requests across
1/5/10/20 workers). It uploads `retrieval-quality-mssql` with aggregate timings
and opaque case metrics. It is intentionally labelled
`synthetic-real-mssql-not-production`: this is real SQL execution but not a
production IPM/UMUH dataset, Roslyn quality evaluation, or agent correctness
measurement. The benchmark refuses to seed any nonempty or differently named
database.
