# Knowledge — shared SQL Server knowledge service

Knowledge stores reviewed claims and evidence, revision history, personal /
project / organization rules, Git source observations, Roslyn symbols and
relationships, Confluence documents, architecture decisions, traceability,
runtime observations and NUnit execution reports in SQL Server.

The current target is **fresh schema v9**. SQLite and earlier SQL schema
versions are not supported by this release. The server package contains only
the active SQL runtime and independent validation/source analysis. Historical
local-source files and docs are not active runtime contracts. No migration from v8 is provided; install into an empty database. Existing
SQLite stores are not opened or modified.

## Initial setup (empty database)

The operator creates the database and sets the service's `KNOWLEDGE_MSSQL`
connection string. The application does not create or drop databases.
SQL Server 2022 and Microsoft ODBC Driver 18 are qualified by CI. Use database
compatibility level 130 or higher. Initialization checks the level and probes
OPENJSON before creating the schema. It does not change database settings.

Install Python 3.12 and the package (`python -m pip install .`). Set a
random operator-only `KNOWLEDGE_INIT_TOKEN` (32–256 characters) in a secure
environment. The bootstrap connection must have permission to create the kn
schema, tables, indexes and views in the designated database.

Configure a trusted server-side source mapping (`sources.json`), for example:

    {
      "IPM": {
        "root": "C:/Git/IPM",
        "ref": "refs/remotes/origin/main",
        "semantic": {
          "analyzer": "C:/LLM/Knowledge/Knowledge.SemanticAnalyzer.dll",
          "solution": "IPM.sln",
          "target": "net10.0"
        },
        "bootstrap": {"organization": "Team", "principal": "Pavel"}
      }
    }

Use the actual authoritative ref, solution and target, and arrange trusted
Git fetches on the server. `bootstrap` defines the approved initial owner;
it is not supplied by the client. A .NET project requires a semantic
configuration. Non-.NET projects can omit it. Start:

    knowledge-server serve --sources sources.json

The service runs a durable source/semantic worker and listens on loopback;
use an HTTPS reverse proxy for remote clients. It can wait for an empty
database without implicitly creating the schema. A separate worker process
is also supported when needed.

In DSH, map the local checkout to the server project, choose a random
per-user `KNOWLEDGE_TOKEN` (32–256 characters for first enrollment) and
configure the matching operator initialization secret. Open the project and
run **/knowledge-init**. No separate provision, update or Roslyn command is
needed for the first owner:

1. Create all schema objects if absent, never upgrade an older schema.
2. Register the allowlisted organization, project, owner and hashed user
   token if absent, without changing existing roles or reviving revoked tokens.
3. Populate the current trusted Git snapshot, file inventory and lexical
   source observations. For .NET, populate Roslyn symbols, relationships
   and derived architecture for the configured solution.
4. Return `state: ready` and counts only after actual indexing is complete;
   report semantic coverage gaps explicitly. Missing configuration or a
   failed job is not readiness.

Repeated invocations reuse a current snapshot and graph or resume existing
durable jobs, including after client cancellation. No duplicate project,
token or index data is created. The operator secret is never used for ordinary
queries. Remove it when enrollment is finished and use least-privileged SQL
runtime credentials. A previously authorized contributor can rerun
initialization for the same project without the operator secret.

The initialized source index supports `knowledge_context`, source queries,
symbol queries and architecture immediately. Derived source data is not
automatically promoted into independently reviewed business claims;
Confluence, runtime and NUnit execution data require actual source material,
not invented records. Existing reviewed data is preserved.

For additional participants, use the trusted operator CLI:

    knowledge-server provision --organization Team --project IPM --principal Member --role contributor

The generated per-user API token belongs in the client's `KNOWLEDGE_TOKEN`.
See [DSH client](dsh/README.md) for the mapping and commands. The server
provisions and revokes tokens with separate operator credentials. Grant only
the DML rights required by API and worker operations after bootstrap;
ordinary users must not have schema DDL or token management permissions.

Optional snapshot read isolation: the DBA enables it using
`knowledge-server enable-snapshot-reads`, then the service sets
`KNOWLEDGE_SNAPSHOT_READS=1`. Monitor tempdb/version store. Diagnostics:
`knowledge-server diagnostics` (optional `--interval 60`, `--plans`).
Query Store/DMV visibility depends on the monitoring account permissions.

### SQL storage and indexing diagnostics (J01–J04)

See [historical storage qualification](docs/SQL-STORAGE-QUALIFICATION.md) for the experiments leading to v9.

- `knowledge-server diagnostics` includes per-index allocated/used pages,
  IO, blocking, Query Store CPU/read statistics, transaction log, version store
  and server/compatibility information. Missing permissions are reported.
- Run `knowledge-server diagnostics --json-sizes` only on a test/restored copy
  or during a suitable maintenance window. This one-shot opt-in scan reports
  per-column logical bytes (19 JSON columns and two compressed archives),
  non-null counts and maximum length. It returns aggregates only. Do not
  add `--interval` to an expensive sizing scan.
- Source publication groups new files, observations, terms and checkpoint
  deletions. The worker keeps one atomic snapshot publication and durable
  checkpoint transactions. Size and parameter limits still apply. Existing
  files whose observations were reused do not have their terms rebuilt.
- Semantic root filters for .NET project and source path are applied before
  the candidate cap. Traversal can still return related symbols from other
  projects/files. A finished initialization job for a previous configuration
  or source identity can lead to a subsequent refresh.
- The scale benchmark runs a source/Roslyn scenario (100 generated C# files by
  default when the real analyzer is configured). Set
  `KNOWLEDGE_SCALE_SOURCE_FILES=20..1000` to vary the fixture. The benchmark
  emits stage durations, Python CPU, SQL execute counts and approximate bound
  parameter bytes, result digests, p50/p95 for concurrent RPC reads and storage
  diagnostics. SQL execution duration includes driver/network effects and
  excludes result iteration; it is not SQL CPU time. No production data is
  needed. Capture real IPM/UMUH baselines separately with a test copy.

### v9 storage layout

- `semantic_edges` stores typed scope-local integer endpoints, stable edge
  kinds, normalized file proofs and binary public digests. Both directional
  indexes cover the bounded traversal; public symbol IDs are restored through
  `semantic_node_ids`.
- `semantic_graphs` stores the compact graph header; architecture summary
  lives once in `semantic_graph_summary`. The manifest binds both parts and
  the full public digest. Architecture reads and traceability verify the
  reconstructed full graph.
- `review_details` stores reason and optional source once per approved batch.
  Revisions reference the shared row via a scoped integer key and retain
  typed lifecycle and successor. Ordinary revisions have no review key.
  JSON remains for canonical domain payloads and bounded bulk transport.
- Public API responses, history pagination and authorization are unchanged.
  Fresh initialization is the only supported installation path. Existing
  schema versions are refused, not upgraded.

## Retrieval quality

See [R01–R03 retrieval quality](docs/RETRIEVAL-QUALITY-R01-R03.md) for read-only baseline/eval tooling and optional context diagnostics. The runner does not change SQL schema, ranking or source authority.

See [R04/R05/R08/R10 synthetic experiments](docs/RETRIEVAL-EXPERIMENTS-R04-R05-R08-R10.md) for isolated identifier, weighting and packing alternatives. They run only in test tooling, never in the enabled server ranker.

## Verification

- Server tests: `python -m unittest discover -s tests -p "test_server*.py" -v`.
- Client tests: `cd dsh; npm test`.
- Real MSSQL integration: disposable database via `KNOWLEDGE_TEST_MSSQL`,
  independent empty bootstrap via `KNOWLEDGE_TEST_MSSQL_INIT`,
  million-record benchmark via `KNOWLEDGE_TEST_MSSQL_SCALE`.
- v9 targeted synthetic parity/concurrency benchmark: `python tests/benchmark_mssql_v9.py`
  with `KNOWLEDGE_TEST_MSSQL_V9` pointing to an empty disposable database.
  Optional historical comparison uses a distinct disposable reference DB and
  `--reference-src` to an independent historical Git checkout. It is not a migration tool.
- CI builds the external Roslyn analyzer and exercises native semantic
  indexing. Never target a real project database from these tests.

Historical documents are retained for context, not deployment instructions.
