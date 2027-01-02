# R04/R05/R08/R10 — isolated retrieval experiments

Base: `e514d6dc3a49e2819b9bfeacb70de7fd911c870f` (R01–R03).
Status: **synthetic experiments, not production release**. No files under
`src/` or `dsh/`, RPC schema, default ranker, MSSQL Knowledge tables,
init/update, or working IPM/UMUH snapshots changed. R06/R07/R09 and the
real release gate of R10 are not completed. Local agent can continue to
collect baseline on the unchanged runtime.

## Run

From Knowledge/ with the installed package or `PYTHONPATH=src`:

```powershell
$env:PYTHONPATH = "src"
python tests/benchmark_retrieval_experiments.py --output C:/Private/experiments.json
python -m unittest discover -s tests -p "test_server*.py" -v
```

Exclusive report creation protects prior runs. A synthetic real-SQL shadow
math check is opt-in via `--sql-check` and `KNOWLEDGE_TEST_MSSQL_QUALITY`
pointing to the disposable **KnowledgeQualityTest** database; it checks
database name before creating connection-local temp tables. CI runs
this check and uploads `retrieval-experiments`. No persistent DDL, no
seed into production, no output of DSN or private records.

## Design

- **R04:** `features` retains full words, exact qualified names, underscore
  aliases and case/acronym/underscore/digit components (including Unicode).
  A single 128-term admission set bounds lexical matches **and** name
  bonuses. The separate lexical shortlist applies project scope and strict
  authority filtering before its 250-candidate cap, with explicit path and
  complete name priority. A qualified query is atomic; a partial component
  does not establish a missing name. With an admitted complete name in the
  query, ranking requires at least one full-name or path anchor, and then
  allows standalone query words to retrieve independent supporting evidence.
  This conservative guard can suppress useful context when the requested
  name has no anchor. It is not symbol resolution or evidence of nonexistence.
- **R05:** same shortlist, three alternative rankers: binary overlap,
  IDF-weighted overlap using project-local DF/N, and BM25 with actual
  occurrence TF and expanded-token document lengths (k1=1.2, b=0.75).
  BM25 uses nonnegative IDF log(1+(N-df+0.5)/(df+0.5)). Statistics are
  precomputed per synthetic corpus. The baseline uses current terms/query_terms,
  mimics bounded SQL selection in memory, and calls the real domain.context.
  Candidate, ranked and delivered proof-group recall are scored independently.
  SQL shadow checks numerical overlap, candidate ordering and ranking on
  temporary term/TF/length tables; exact/path policy is shared Python code,
  not independently implemented in SQL. This does not measure production
  SQL execution plans, indexing cost or latency.
- **R08:** same ranked candidates compared with rank-order and
  novelty/byte greedy atomic claim+active-proof bundles; uses existing
  JsonBudget and delta. The greedy rule has no access to gold: it
  uses matched terms, relevance, novel paths, actual incremental
  canonical UTF-8 bytes. Feasible exact-name/path bundles retain their rank
  order ahead of cheaper partial matches; missing/inactive proofs are
  skipped. Gated repacking only triggers on byte pressure, max_items > 1
  and no explicit path hints. It rejects replacements losing already
  delivered exact/path anchors (including unchanged delta bundles).
- **R10:** 20 additional deterministic server tests cover case splitting,
  exact matches, cap ordering and diagnostics, name guards and mixed
  questions, independent stage losses, project-local DF, TF/dl under
  both ID orders, scope/authority, missing/inactive proof and unverified
  claims, atomic bytes, exact bundle protection, shared proofs, valid/invalid
  delta and conflicting claims, comparisons, and no mutation of the baseline.

## Synthetic evaluation

66 visible dev cases (54 positive, 12 negative), two invented projects,
35 claims per project. Compound identifiers and rare-term wins are
intentionally present. The data are purposely enriched for failure modes,
not representative production sampling. No holdout claim; repeated
queries must deliver identical proof fingerprints. All alternatives use the
same requests/limits; gold is used **only after retrieval**, to grade
candidate/ranked/delivered proof groups. Existing R01 metrics are retained.
The extra bundle Hit@1/MRR measure the first claim+proof bundle, not the
first evidence unit; the latter can have a claim before the proof and is
not silently redefined. CPU latencies are in-process only and are not SQL SLA.

| Variant | Candidate recall | Delivered recall / CER | Multi-source CER | Negative retrieval empty |
|---|---:|---:|---:|---:|
| Baseline | 70.4% | 55.6% | 4/8 | 10/12 |
| Split identifiers | 100% | 85.2% | 4/8 | 12/12 |
| Split + IDF | 100% | 85.2% | 4/8 | 12/12 |
| Split + BM25 | 100% | 88.9% | 4/8 | 12/12 |
| Baseline + always greedy | 70.4% | 61.1% / 59.3% | 6/8 | 10/12 |
| IDF + always greedy | 100% | 90.7% / 88.9% | 6/8 | 12/12 |
| IDF + gated byte-pressure greedy | 100% | 88.9% | 6/8 | 12/12 |
| BM25 + gated byte-pressure greedy | 100% | 92.6% | 6/8 | 12/12 |

The broad expanded shortlist contains 482 candidates across requests;
212 remain after the name guard. This count difference is not a
proof-group recall loss by itself. All positive required groups are
in the ranked lists of this fixture. A separate mixed-query test
demonstrates and measures a conservative guard's possible rank-stage
loss when a known standalone term occurs alongside an unanchored name.
All twelve negative dev questions produce no delivered evidence under
each experimental split/IDF/BM25 variant. This is retrieval emptiness,
not a model refusal metric.

The two remaining multi-source cases have max_items=1; two independent proof
bundles cannot be delivered under that constraint. The strongest variant
also misses the two rare-versus-multiple-common-term business cases
under max_items=1. The gated packer recovers both feasible byte-pressure
cases without exceeding max_bytes/max_items. ID order for the TF and
length contrasts is mirrored across the projects.

Paired CER:
- baseline → split: +29.6 pp (16 improved, 0 regressed);
- split → IDF: no change;
- IDF → BM25: +3.7 pp (2 improved, 0 regressed, p=0.5);
- IDF → always greedy: +3.7 pp (3 improved, 1 regressed); reject as default;
- IDF → gated and BM25 → gated: +3.7 pp each (2 improved, 0 regressed,
  p=0.5 for each).
- baseline → BM25 + gated: 30/54 to 50/54 (+37.0 pp).

Many fixtures share structure across projects; percentages, paired CIs and
p-values are diagnostics of the synthetic experiment only, not statistical
proof for production. The real baseline uses an entirely different
corpus; do not compare these numbers directly to the R01–R03 32-case SQL
pilot. BM25 and gated packaging warrant real A/B; no persistent TF/dl index
or production activation is justified yet. Local offline tests passed;
SQL shadow and MSSQL integration tests require the disposable SQL Server
CI runner. No activation without real measurements, negative/authority
gates, production SQL plans/IO/reindex qualification and user approval.
Max item/byte limits remain invariant.
