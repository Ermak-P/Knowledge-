> Historical design notes (schemas v1–v7). Not deployment instructions for the current fresh-only v8 server. See [current setup](../README.md).

# K66–K80: shared SQL Server mode (preview, not production cutover)

The target is one shared SQL Server database, accessed only by the Knowledge
server and authorized maintenance operators. DSH talks to the server over HTTP.
The legacy SQLite mode remains unchanged and must not be used as a second
synchronized authority. Do not switch a production team until the gates below
pass. The local development environment has no SQL Server/ODBC; CI runs a disposable SQL Server 2022 instance with ODBC 18.

## Scope and acceptance

| ID | Implemented | Outstanding before production |
|---|---|---|
| K66 | Storage protocol, backend-neutral graph validation and separate server adapter | Existing SQLite Core workflows still need complete provider extraction |
| K67 | SQL tables for projects, memberships, current records, links, revisions, proposals, rules, queue, source snapshots and audit | Normalize and activate all archived Confluence, semantic and maintenance data |
| K68 | pyodbc provider and transactional installer; schema v2 tested on SQL Server 2022 | Qualify the actual corporate SQL Server version, runtime account and query plans |
| K69 | Single project fence, atomic publication, historical revisions, compare-generation review, idempotent admission and scoped human source verification | Native lifecycle retire/supersede, re-verification of previously confirmed claims, and full verified-source publication parity |
| K70 | Per-project isolation, concurrent reads, fenced source-worker lease; concurrent SQL tests passed | Fault injection, prolonged mixed workloads and production tuning |
| K71 | Personal rules, project rules, organization rules with independent org admin role | Canonical cross-project knowledge scopes and explicit organizational ownership model |
| K72 | Expiring/revocable random token, project roles, no self-review, separate org role, HTTPS ingress, bound parameters | SSO/AD integration if required, infrastructure ACL and real server security test |
| K73 | Central durable queue for personal rules and trusted Git refresh; fenced lease, retries; DSH delivery outbox | Semantic learning/Confluence/other native jobs must be ported |
| K74 | Consistent SQLite backup, project identity check, row archive and read-back digest, canonical records and history, idempotent import | Validate on actual IPM/UMUH snapshots and transfer operational state into active providers |
| K75 | Versioned RPC HTTP API with bounded transport and typed actions | Native API parity and production TLS/load deployment |
| K76 | Explicit DSH server mode, no local Python startup, mapped workspaces, remote tools/commands | Delta, full tool catalog, authoritative upstream freshness verification |
| K77 | Zero source-file reads for unchanged revision/policy, incremental source updates and affected-component graph validation with global uniqueness checks | Checkpoint large scans and measure dense connected graph workloads |
| K78 | Indexed bounded lexical retrieval, selected record/evidence materialization; bounded HTTP concurrency | SQL execution plans on real project data, full-text/semantic search and sustained load |
| K79 | Durable mutation audit; authenticated Prometheus HTTP/queue metrics | Provision Grafana datasource/dashboard and alerts in actual infrastructure |
| K80 | Real SQL integration scenarios in CI and read-only multi-user HTTP benchmark | Re-run with actual project data and network topology; measure mixed read/write load |

No historical record is silently declared current. Context and lookup mark
historical assertions as needing verification. Source context provides bounded
lexical navigation only, not Roslyn symbol binding or runtime evidence. Remote
proposals cannot mark claims confirmed or overwrite existing evidence. The
server is intentionally missing full legacy workflow parity.

## Deploy a test instance

1. Create a dedicated empty database with a DBA. SQL Server must support JSON
   validation (ISJSON). Use Microsoft ODBC Driver 18 for SQL Server with
   certificate validation. Keep the connection string in a secret manager or
   environment variable, not repository settings. The DSH client does not get
   SQL credentials.
2. Install in the server environment: `python -m pip install ".[server]"`.
3. Set `KNOWLEDGE_MSSQL` to the connection string. Example shape (replace with
   your environment): `Driver={ODBC Driver 18 for SQL Server};Server=SERVER;Database=Knowledge;Trusted_Connection=yes;Encrypt=yes;TrustServerCertificate=no`.
   Run `knowledge-server install` with the installer account. For schema v1 upgrades, stop existing Knowledge server/worker processes first and back up the target database; install rebuilds derived indexes in one transaction. Do not run against
   an existing unrelated database.
4. Create distinct user tokens using a trusted console. For example:

       knowledge-server provision --organization Team --project IPM --principal Pavel --role admin
       knowledge-server provision --organization Team --project IPM --principal Reviewer --role reviewer
       knowledge-server provision --organization Team --project UMUH --principal Colleague --role contributor

   The `--organization-admin` flag is an explicit DBA operation; project admin
   alone cannot create organization rules. Tokens expire after 30 days by
   default. Do not log the returned token. Store it securely. To revoke an
   account's tokens without possessing a token, run
   `knowledge-server revoke-principal --principal Pavel` with DBA credentials.
5. Use dedicated SQL credentials for the deployed service, not sysadmin or
   db_owner. See the explicit runtime grants below. Start
   `knowledge-server serve --port 8765` on loopback behind a production HTTPS
   reverse proxy. Configure request-body and connection timeouts at the proxy,
   and restrict DB firewall access to the server. `/healthz` is liveness only.
6. Start separately supervised workers via `knowledge-server worker --sources sources.json`.
   A trusted operator creates sources.json on the server, e.g.:

       {
         "IPM": {"root": "C:/Git/IPM", "ref": "refs/remotes/origin/main"},
         "UMUH": {"root": "C:/Git/UMUH", "ref": "refs/remotes/origin/develop"}
       }

   Refs must be set to the real authoritative branches for your environment;
   these are illustrative, not automatic settings. A trusted scheduled Git
   fetch must refresh the remote-tracking ref; the worker reads the local
   immutable Git commit, never an arbitrary client-supplied path or command.
   Source jobs run outside the request thread and lease for 20 minutes; a
   stale lease owner cannot publish. A replacement worker retries expired
   jobs. Large scans exceeding the lease need chunked checkpoints before
   production. Network/API errors are not mistaken for success.

### SQL runtime permissions

Create your database user and role according to corporate policy, then grant
only the following schema-scoped permissions to the role (not to clients).
The service does not need DDL, token issuance, migration/archive writes or
organization-admin provisioning rights. Use a separate DBA account for those
operations. Run these grants after install. Schema v2 requires the new index grants:

    CREATE ROLE knowledge_runtime;
    GRANT SELECT ON SCHEMA::kn TO knowledge_runtime;
    GRANT INSERT, UPDATE ON kn.records TO knowledge_runtime;
    GRANT INSERT ON kn.revisions TO knowledge_runtime;
    GRANT INSERT, DELETE ON kn.record_links TO knowledge_runtime;
    GRANT UPDATE ON kn.projects TO knowledge_runtime;
    GRANT INSERT, UPDATE ON kn.proposals TO knowledge_runtime;
    GRANT INSERT, UPDATE ON kn.jobs TO knowledge_runtime;
    GRANT INSERT ON kn.rules TO knowledge_runtime;
    GRANT INSERT ON kn.audit TO knowledge_runtime;
    GRANT INSERT, UPDATE ON kn.source_snapshots TO knowledge_runtime;
    GRANT INSERT, UPDATE, DELETE ON kn.source_files TO knowledge_runtime;
    GRANT INSERT, DELETE ON kn.claim_terms TO knowledge_runtime;
    GRANT INSERT, DELETE ON kn.claim_statements TO knowledge_runtime;
    GRANT INSERT, DELETE ON kn.source_observations TO knowledge_runtime;
    GRANT INSERT, DELETE ON kn.source_terms TO knowledge_runtime;
    GRANT INSERT ON kn.claim_verifications TO knowledge_runtime;
    -- ALTER ROLE knowledge_runtime ADD MEMBER [your_server_database_user];

The broad schema SELECT supports the server's authorization and history reads;
restrict direct SQL access to this trusted application account. The runtime
cannot modify audit rows or token/membership administration.

## Migration without data loss

Stop all legacy publishers for the cutover window. Keep the original SQLite
database and separate backup; do not remove it. Determine the exact source
`metadata.project` identity from the existing SQLite database. For each
workspace use an independent target project. Preview does not require ODBC:

    knowledge-server migrate --sqlite C:/Git/IPM/.knowledge/store.sqlite3 --identity SOURCE_ID --project IPM

Record the returned digest/counts. With an admin token in
`KNOWLEDGE_TOKEN`, a dedicated maintenance SQL account, and an empty target:

    knowledge-server bind-migration --identity SOURCE_ID --project IPM
    knowledge-server migrate --sqlite C:/Git/IPM/.knowledge/store.sqlite3 --identity SOURCE_ID --project IPM --expected-digest PREVIEW_DIGEST --apply

The migration backs up the SQLite snapshot into a temporary local database,
checks SQLite structure, compressed control records, plans, queue ownership, revisions, Confluence integrity and record graph, preserves a full verified SQLite backup outside MSSQL (schema v5), compares read-back SHA-256
manifest, and copies current records and revisions in one SQL transaction. See the v5 section below.
The one-time explicit binding prevents importing the same source identity into a different project. Apply requires the exact preview digest. A matching retry returns a duplicate receipt; a different snapshot refuses
overwrite. It does not automatically consume old candidates or make legacy
operational/Confluence/semantic state active. Original files are untouched.
Allow sufficient temp space and SQL transaction-log capacity for the entire
migration, and verify the exact real snapshots before production. Restoring
the complete legacy workflow still requires the original SQLite backup.
Do not run old and new publishers simultaneously after a cutover.

## DSH server-mode configuration

Supply `KNOWLEDGE_TOKEN` securely to DSH. Example plugin configuration:

    serverUrl: https://knowledge.example.internal
    serverProjects:
      C:/Git/IPM: IPM
      C:/Git/UMUH: UMUH
    serverTokenEnv: KNOWLEDGE_TOKEN
    contextTimeoutMs: 5000
    semanticLearning: true

The mappings must point to real local workspace roots. No SQLite directory
or Python subprocess is needed by DSH in server mode. A personal rule from
an exact native user event is stored in a durable private delivery outbox
(default ~/.knowledge/server-outbox; configurable serverSpoolDir) until the
server acknowledges the request. The outbox is namespaced by endpoint and
token fingerprint; do not copy outboxes to other accounts. Restrict directory
access using OS permissions, particularly Windows ACLs. Rotating a token does
not automatically transfer another token's unacknowledged entries; inspect
and reconcile them before rotation. This is not a second canonical database.
Set semanticLearning=false to disable automatic personal rule delivery.

`/knowledge-status` checks server state; `/knowledge-init` checks a provisioned
project; `/knowledge-update` queues trusted source refresh; `/knowledge-learning-retry`
retries outbox delivery and reports quarantined receipt IDs and machine-readable
errors. Permanently malformed payloads remain on disk as `*.failed.json` for
operator inspection; they do not consume retry slots. Inspect and archive these
receipts to release disk quota. Authorization and service failures remain retryable.
Context reads may coalesce a background refresh when the captured snapshot is missing or older than 15 minutes; no foreground blocking. Source verification is limited to a captured local ref.
Approved advisory claims are included by default and remain clearly marked as needing confirmation. An independent reviewer can use the review RPC with confirm_source=true, source_revision and source_identity from source_status to attest a claim against an exact matching source file hash in the captured local Git revision. A different snapshot invalidates that verification for reads. This is human review of claim meaning, not compiler or upstream proof.
No automatic legacy fallback on network failure; missing functions are
reported by knowledge_capabilities. The original local mode is unchanged
when serverUrl is absent.

## Review and load gates

- `python -m unittest discover -s tests -p "test_server*.py" -v`: pure domain,
  real local SQLite snapshot preview, Git incremental observations, HTTP
  concurrency and authentication.
- `node --test dsh/test/server.test.js`: transport, HTTPS admission,
  workspace isolation and per-token durable outbox.
- Create an **isolated disposable test SQL Server database**, set
  `KNOWLEDGE_TEST_MSSQL` (not the production connection) and run the Python
  test suite again. CI also runs it automatically. The real integration tests create random projects/principals,
  installs schema, races publications, validates scope isolation, queue
  idempotency, token revocation and migration read-back. It leaves synthetic
  rows in the disposable DB; drop the isolated DB afterwards.
- Run `python tools/benchmark_mssql_server.py --url https://HOST --project TEST --task "Synthetic basket" --workers 8 --requests 200` with
  `KNOWLEDGE_LOAD_TOKENS` containing at least two distinct authorized token
  strings (JSON array). Increase workers to the real team load. Compare
  cold/warm p50, p95, p99, throughput and errors; no performance gain assumed.
- Expose metrics through HTTPS only with separately configured
  `KNOWLEDGE_METRICS_TOKEN`. Grafana/Prometheus queries:
  `sum(rate(knowledge_http_requests_total[5m]))`,
  `sum(rate(knowledge_http_requests_total{status=~"5.."}[5m]))`,
  `knowledge_jobs{state="pending"}`, `knowledge_oldest_ready_job_seconds`.
  No bearer token or source text is logged; metrics have no project/user label.
- Test a real SQL backup/restore, worker termination before commit and lease
  takeover, DB unavailability, concurrent migration/review, revoked user,
  actual IPM/UMUH parity and measured latency. Production activation is blocked
  until these checks and the outstanding K66–K80 items are complete.

## Independent review corrective changes

The review specifically addressed a potentially unsafe SQL index-specific
locking fence, lease expiry fencing, source refresh job isolation, SQL reserved
identifiers, nonclustered wide link key, generation conflict handling,
authenticated organization-scope rules, rejection of client-confirmed evidence,
lossless archive hash verification, idempotent replay, byte/UTF-16 bounds,
HTTP request/response limits, redirect rejection and network retry outbox
isolation. It also identified unresolved full-provider parity, incremental
canonical validation, source freshness and SQL integration/load testing.

## Schema v2 and review fixes R01–R14

Run `knowledge-server install` using the installer credential before starting
the revised service or worker, including when upgrading a v1 preview database.
Stop old preview processes during the upgrade. The installer serializes schema
updates, backfills the derived indexes in one transaction, and records schema
version 2 only after success. No destructive migration is performed. Existing
v1 imports must be explicitly bound to their archived source identity before
a migration retry; do not bind based on a guessed checkout.

Search now uses project-scoped inverted term indexes for claims and source
observations, with a bounded candidate result and selective evidence reads.
No whole-project cache cliff. Publication validates the connected components
affected by old and new graph edges and separately checks global exact
statement uniqueness. A densely interconnected graph may still require
validation of a large component. Source jobs perform no file-row reads for an
unchanged Git ref and policy; a changed revision reads compact prior inventory
metadata to compute a consistent identity and reuses unchanged observations.
Migration and index construction use parameter- and byte-bounded multi-row
inserts. Readers and writers acquire shared/exclusive project fences in one
order, and worker transaction failures back off without terminating the service.

The profile regressions include a portable relational query harness for
selection, isolation, batch bounds and graph validation; it does not simulate
SQL Server locks, actual T-SQL or ODBC behavior. The real SQL suite is required
for deployment. The GitHub CI SQL job creates a disposable database and
exercises publication/reader contention, source review, migration and 1/5/10/20
concurrent users. The load timings are observations, not production SLOs.

Remaining product parity limits are unchanged: complete native Roslyn,
Confluence, engineering graph and semantic learning, legacy workflow replay,
and delta delivery are not yet fully ported. No production cutover until the
actual database and deployment-specific acceptance tests pass.

### R01–R14 SQL Server qualification baseline

[Knowledge CI run 52796983102](https://github.com/Ermak-P/Knowledge-/actions/runs/52796983102)
(2026-12-30, disposable SQL Server 2022, ODBC 18, loopback): 24 server tests
passed, including all three real SQL integration scenarios.

15,000 canonical records (7,500 claims and 7,500 supporting evidence records),
40 context requests per concurrency level, distinct tokens; p95 measured at
the Python storage `execute` boundary (includes connection/authentication, not
HTTP/TLS or production network latency):

| Concurrent readers | p95 (ms) |
|---:|---:|
| 1 | 3.29 |
| 5 | 18.16 |
| 10 | 33.69 |
| 20 | 67.41 |

This synthetic selective lexical-query baseline is not an SLA or evidence of
production-scale import/Discovery throughput. Production qualification requires
actual IPM/UMUH snapshots, corporate database permissions, fault testing and
load covering both readers and writers.

## Schema v3: native server completion

Upgrade in a maintenance window: stop the server and workers, back up the
SQL database, reinstall `.[server]`, run `knowledge-server install`, extend
runtime grants, and restart both services. The installer upgrades in one
transaction; no SQLite file is needed by SQL-mode workers or clients.

### Native review and legacy data

`batch_submit` accepts `{expected_generation, batch}` using the existing v2
lifecycle envelope (add/update/retire/supersede/reactivate with exact expected
record revisions). `batches` and `batch_get` show a pending review; a different
reviewer calls `batch_review` with `{id,decision}`. For source confirmation
include `confirm_source`, `source_identity`, `source_revision`. No automatic
confirmation or historical replay. A confirmed claim's evidence cannot change
without including it in the reviewed batch. Graph constraints are checked on
connected components, and duplicate active statements are checked globally.

Pending and deferred legacy candidates are transferred to `legacy_candidates`
(read the exact candidate via `legacy_candidate`). `legacy_decide` with
`decision=submit`, `expected_generation`, and its ID creates an independent
review batch; `dismiss` preserves a deliberate rejection. Neither recreates
historical authority or old plans automatically. An older imported project can
activate this inbox and document snapshots by running the exact original
migration again with the same verified digest. Legacy archive receipts are
still verified. Source-bound outdated candidates need fresh review; they are
not silently rebased. Old operational plans and job receipts are retained as
archive evidence, not executed blindly.

### Roslyn, documents and learning

Worker source configuration now accepts optional server-controlled `semantic`:

```json
{"IPM":{"root":"C:/Git/IPM","ref":"refs/remotes/origin/main","semantic":{"analyzer":"C:/LLM/Knowledge/Knowledge.SemanticAnalyzer.dll","solution":"IPM.sln","configuration":"Debug","target":"net10.0","timeout":600}}}
```

The analyzer DLL must be installed outside the trusted checkout. An explicitly
configured `evaluated: true` enables the existing trusted evaluated MSBuild
path; keep it off for untrusted repositories. `/knowledge-update` captures
Git; `/knowledge-semantic-refresh` enqueues Roslyn. SQL stores bounded,
source-bound derived symbol, relationship and DI indexes. The read tools
`knowledge_symbols`, `knowledge_impact`, `knowledge_tests` use indexed
navigation for the captured primary revision. Runtime behavior, coverage and
absence are not proven by a static graph. Secondary worktree/diff analysis is
not a server capability.

An admin uses `document_scope` with `{roots:["https://HOST/wiki"],spaces:[]}`
(the roots are URL prefixes with path-boundary checks; spaces are optional).
A reviewer can register a complete page with `document_register` and read it
with `document_get` or `document_search`. The DSH setting
`serverCollectConfluence: true` enables durable background collection from
successful native Confluence page reads; the account needs reviewer rights.
No arbitrary URL is fetched by the server. Versions are immutable and
client-reported; imported page content starts unverified until re-registered.
Exact document quotes may support independently reviewed advisory claims,
never automatic implementation confirmation. `/knowledge-confluence` lists
registered pages; automatic full space enumeration and certified coverage are
not yet portable. Transport bounds page size; use explicit bounded collection
for large documents.

DSH background source learning uses the existing bounded independent model
review of observed native reads, persists proposed lessons to the private
outbox, and delivers them to the shared SQL queue. The worker rechecks exact
Git hashes and line text before creating a pending independent human review.
No local Python startup or SQLite runtime database. Exact explicit personal
rules remain separately scoped. Source extraction checkpoints and lease
heartbeats allow retry after interrupted scans, without publishing unfinished
observations. Delta context `known={}` exposes exact returned fingerprints;
only verified claims with complete unchanged evidence can be elided.

### Additional runtime grants for v3

```sql
GRANT INSERT, UPDATE ON kn.review_batches TO knowledge_runtime;
GRANT UPDATE ON kn.legacy_inbox TO knowledge_runtime;
GRANT INSERT ON kn.lesson_admissions TO knowledge_runtime;
GRANT INSERT, UPDATE ON kn.document_scopes TO knowledge_runtime;
GRANT INSERT, UPDATE ON kn.documents TO knowledge_runtime;
GRANT INSERT ON kn.document_versions TO knowledge_runtime;
GRANT INSERT, DELETE ON kn.document_terms TO knowledge_runtime;
GRANT INSERT, DELETE ON kn.evidence_paths TO knowledge_runtime;
GRANT INSERT, DELETE ON kn.source_checkpoints TO knowledge_runtime;
GRANT INSERT, DELETE ON kn.semantic_graphs TO knowledge_runtime;
GRANT INSERT, DELETE ON kn.semantic_nodes TO knowledge_runtime;
GRANT INSERT, DELETE ON kn.semantic_names TO knowledge_runtime;
GRANT INSERT, DELETE ON kn.semantic_edges TO knowledge_runtime;
GRANT INSERT, DELETE ON kn.semantic_di TO knowledge_runtime;
GRANT INSERT, DELETE ON kn.semantic_di_links TO knowledge_runtime;
```

Legacy migration activation remains a maintenance operation. Do not grant the
runtime identity INSERT on the archive, migration receipt or inbox tables.
Corporate DB qualification and actual IPM/UMUH data cutover remain separate
from disposable CI. The legacy engineering registry, autonomous Confluence
coverage workflows, and external infrastructure configuration still require
explicit migration/qualification; no silent SQLite fallback is introduced.

## Schema v4: typed registry and document review

The installer upgrades v3 to v4 transactionally. The engineering registry
preserves original typed decision, trace, dictionary, NUnit and runtime
histories, including archived revisions, in SQL tables. Re-run the exact
validated legacy migration to activate this separate registry for an older
migration receipt. Imported decisions and aliases are historical until an
administrator re-reviews the exact `engineering_save` update with
`expected_revision`. Runtime measurements and imported NUnit results remain
operator-reported observations, not live verification. `legacy_instructions`
(admin only) exposes historical operational records; `legacy_instruction_decide`
requires explicit personal or project authorization for applicable exact user
instructions. Machine-bound procedures and triggers are never replayed.

Read tools now include decisions, reviewed dictionary expansion, typed
traceability, NUnit reports, architecture project summaries, runtime
observations and a project-wide coverage summary. Source line endpoints with
only matching hashes are marked hash-matched-only; they are not silently
promoted to fully verified trace endpoints. This server does not distribute
private working-tree overlays or execute machine-bound instructions.

The Confluence command supports explicit page requests through the configured
native MCP and bounded, resumable review of registered page chunks. Each
submission binds an exact snapshot, Unicode offset and content SHA-256; only
exact quotes can support pending advisory claim batches. Client-reported
chunk coverage is not proof of correct extraction, complete space discovery
or implementation. Existing statements require separate manual revalidation.
The next run resumes at the committed offset, not at the beginning. Disjoint
native batches can be independently approved after unrelated generation
changes: each approval revalidates exact record revisions, source bindings,
graph constraints and global duplicate statements under the project fence.

Additional runtime grants:

```sql
GRANT INSERT, UPDATE ON kn.engineering_current TO knowledge_runtime;
GRANT INSERT ON kn.engineering_history TO knowledge_runtime;
GRANT INSERT, DELETE ON kn.engineering_terms TO knowledge_runtime;
GRANT UPDATE ON kn.legacy_operational TO knowledge_runtime;
GRANT INSERT, UPDATE ON kn.document_review_progress TO knowledge_runtime;
GRANT INSERT ON kn.document_review_receipts TO knowledge_runtime;
GRANT INSERT ON kn.document_findings TO knowledge_runtime;
```

Engineering activation and original legacy operational history are maintenance
only. The shared server remains the sole canonical authority. Real corporate
cutover, complete autonomous Confluence search/children traversal, historical
plan execution, and production service qualification still require environment
and scope constraints; no hidden SQLite fallback is used.

## Schema v5: storage deduplication (DB01–DB04)

Before upgrade stop **all** old server and worker processes, back up SQL Server,
install the updated package and run `knowledge-server install` using the
maintenance identity. The installer upgrades versions 1 through 4 in one
transaction and verifies all indexed observations against the old arrays
before dropping `source_files.observations`. A mismatch aborts the upgrade.
Revision envelopes now store only metadata; the history RPC reconstructs
the original shape including the record. Current records and approved/rejected
proposal bodies remain available. No history is deleted.

### SQLite archives

New migrations do not insert into `kn.legacy_rows`. They preserve a complete,
checked SQLite backup named by the logical manifest SHA-256. Use
`--archive-dir D:/KnowledgeArchives` on apply to place it in a protected,
backed-up directory (default: migration-archives beside the input database).
The filesystem must support atomic hard-link creation in that directory.
Restrict Windows ACLs before running the migration. Keep the backup under
normal backup/restore controls, do not edit it. The SQL receipt stores its
filename, exact file SHA-256, logical digest and row count. The returned
archive_path tells the operator where to retain it. Re-run with the same
source snapshot and archive directory (or use the archive itself as input).
A changed archive is rejected. Preview still performs no writes.

Existing v4 SQL archives are **not** erased by the installer. To reclaim them,
re-run the original reviewed migration with its exact snapshot, digest and
archive directory. Only after comparing both manifests and successfully
publishing/verifying the external archive does the transaction delete the
old SQL archive rows. If the original snapshot is unavailable, retain the
SQL archive. A database backup alone cannot restore the complete legacy
workflow after externalization; include the external archive in backups.
Deletion releases SQL pages for reuse; it does not shrink the data file.

### Job maintenance

The worker transfers successful jobs older than 30 days into
`kn.job_receipts`, at most 100 per minute per worker, one project per batch.
A receipt retains ID, owner, kind, binary request digest, attempts, result
and completion timestamp. Replays return the original completion state;
changed inputs with the same key are rejected. Job listing and metrics
include receipts. Pending, running and dead jobs are retained, and any
job with a source checkpoint is skipped. Failed jobs older than 90 days are
visible via the gaps RPC and the knowledge_dead_jobs_over_90_days metric
for operator review. Existing v4 terminal jobs start
their retention window at upgrade time because exact completion was not
recorded. The DBA can run `knowledge-server compact-jobs` for one batch.
No automatic deletion of failed jobs or audit/proposal history is included;
their review/archive policies are separate (DB10/DB13). Receipt count grows
with distinct accepted jobs, but inputs and scheduling metadata are removed
from the hot queue and the ready index is filtered to pending/running rows.

Additional runtime grants (the runtime already has SELECT on kn schema):

```sql
GRANT INSERT ON kn.job_receipts TO knowledge_runtime;
GRANT DELETE ON kn.jobs TO knowledge_runtime;
```

Only the maintenance/migration identity needs UPDATE on kn.migrations and
DELETE on kn.legacy_rows. Do not grant the runtime identity archive access
beyond its existing read permissions. Use a protected archive directory
separate from Git and published artifacts.

## Schema v6: normalized Roslyn, Confluence and engineering storage

Stop every v5 server/worker and back up SQL Server before upgrading. Run
`knowledge-server install` with the maintenance identity. The upgrade verifies
old checksums and copies before removing redundant columns; all backfill and
DDL are in a single transaction. If an inconsistency is detected the old
schema and data remain intact. Allow sufficient transaction log space and
a maintenance window for rewriting existing semantic payloads.

- `kn.semantic_files` stores each evidenced file once per project and
  semantic scope. Symbol, relationship, DI and architecture proofs store only
  the file ID, line and column. The revision is provided by the graph.
  Readers resolve file IDs in bounded batches and verify the checksum of the
  fully reconstructed proof object. Existing graph digests remain valid.
  DI IDs already are payload digests, so the duplicate digest column is
  removed. Configurations remain separate; this is not a retention policy.
- `kn.document_bodies` stores normalized document text once per project and
  SHA-256, with a foreign key from every version. Separate pages, version
  identities, review receipts and metadata are retained. Current metadata
  may change even if the body and version do not; immutable version metadata
  is therefore retained separately. A title/body-unchanged registration
  avoids rebuilding the lexical index. No content is shared across projects.
- `kn.engineering_history` is the canonical store of each full typed revision.
  `kn.engineering_current` contains its foreign-key pointer and a small
  status projection for filtering. `kn.engineering_current_data` joins the
  current pointer with the historical payload, origin and checksum. Decisions,
  dictionary entries, trace links, test runs and runtime observations retain
  their original read contracts and complete history.

Additional runtime grants (the runtime already has SELECT on kn schema):

```sql
GRANT INSERT ON kn.document_bodies TO knowledge_runtime;
GRANT INSERT, DELETE ON kn.semantic_files TO knowledge_runtime;
```

No automatic shrink or removal of historical versions/scopes is performed.
Freed database pages can be reused; measure actual allocated space and query
latency on a representative restored database before resizing files.

## Schema v7: storage and query efficiency (DB14–DB31)

Back up MSSQL, stop old server/worker processes, upgrade the installed package,
then run `knowledge-server install` with the maintenance identity. The v7
migration validates current record/revision equality, prior observation
checksums, document hashes and metadata, and semantic/engineering records in
the same transaction as DDL. It requires sufficient transaction log space.

- Source file metadata stores common fields as typed columns and restores
  original JSON on read, including the original snapshot identity. Git blob
  aliases and known analysis reason text are reconstructed. Source partitions
  are shared by files in the project. Lexical observations are regenerable
  search projections containing line, statement, category, uncertainty and
  integrity digest; the file key supplies path and hash.
- Knowledge heads now reference immutable revisions via FK. All public
  lookup/history shapes remain unchanged. Current filter fields remain indexed.
- Confluence removes recoverable metadata fields and uses SQL SUBSTRING with
  supplementary-character collation and stored Unicode length. A secondary
  UTF-16 hash, checked inside SQL Server against the original body, protects
  chunk reads without transferring the full body. Large quotes exceeding
  SQL Server's CHARINDEX limit retain the verified full-body fallback.
- Roslyn selection is indexed on snapshot/configuration/target/solution;
  graph traversal fetches bounded frontier groups and per-node edge ranges.
  Old compiled-project diagnostic detail is replaced by a count (a lower
  bound when the previous stored list was capped); architecture connection
  counts remain useful to disclose truncation.
- Binary SHA-256 term keys cut the width of all five term indexes in half.
  Public IDs, digests and other foreign keys retain compatible text forms.
  Engineering terms tokenize content values, excluding JSON property names.
  NUnit cases live in a typed child table; individual test-result resolution
  no longer loads the run's full case array. History reads are batched;
  large records above the requested response budget are omitted.
- Closed proposals and review batches store a lossless SQL COMPRESS archive
  retrievable by the original RPC with original digest validation. History
  and audit are retained. User-visible meanings and confirmation requirements
  are unchanged. No automatic DB shrinking or deletion of approved history.
- The worker reuses up to eight committed inventories keyed by project and
  snapshot (16 MiB encoded metadata per project, 64 MiB total). An unchanged Git reference causes zero file
  reads. Warm incremental refreshes avoid transferring the full old inventory;
  cold starts and large inventories still load it to preserve the established
  snapshot identity. Source file partitions unused by any current file are
  removed.

Runtime grants in addition to earlier versions (SELECT is already granted at
schema level):

```sql
GRANT INSERT, DELETE ON kn.source_partitions TO knowledge_runtime;
GRANT INSERT ON kn.test_cases TO knowledge_runtime;
```

### Concurrent readers and writes

For a dedicated database the DBA may run
`knowledge-server enable-snapshot-reads` and set
`KNOWLEDGE_SNAPSHOT_READS=1` on the application server. This uses transaction
snapshot isolation for read-only RPCs and allows a reader to see a committed
snapshot during a concurrent publication. Token and membership authorization
still use locking reads. Graph/revision and source publications keep the
exclusive project fence. Independent rule writes and job enqueues hold a
shared project fence and use transaction-owned application locks scoped to
the rule key or queue identity/refresh kind; competing workers still take
the exclusive fence. Monitor tempdb/version store.
Do not enable the runtime flag without enabling the database option.

### Diagnostics and load qualification

`knowledge-server diagnostics` returns JSON with per-table/index allocation,
index usage, database IO, blocking, snapshot settings and Query Store runtime
statistics. Use a DBA connection with permissions to read the required dynamic
management views. Missing sections are explicitly marked unavailable.
`--interval 60` streams periodic reports for time-series comparison without
creating additional database tables. `--plans` includes recent Query Store
plans; keep this output private because plans may contain parameter values.
No query text or credentials are returned by default. Query Store must be
enabled by the DBA to collect runtime plan metrics.

CI includes a dedicated disposable database seeded with one million synthetic
claim/evidence records using set-based SQL, then exact searches by 1/5/10/20
parallel clients and overlapping personal-rule writes. The benchmark is in
`tests/benchmark_mssql_scale.py`. Use an empty disposable database only;
set `KNOWLEDGE_TEST_MSSQL_SCALE` to its DSN and optionally set
`KNOWLEDGE_SCALE_RECORDS` to 2000–1000000. Measure actual corporate latency,
plans, growth and blocking separately before making production tuning claims.

The read-only server RPC `test_cases` accepts a `run` ID, optional ordinal
`after`, `limit`, and `max_bytes` to page through a large NUnit run.
Auto Update reports `retry_count` for retries caused by transient maintenance
locks. Refresh/import directives sharing a project and primary revision use
one in-flight operation; a retry retains its original source proof. The server
coalesces pending refreshes separately from a running one, allowing one
follow-up if the trusted Git ref advances while an earlier scan is running.
