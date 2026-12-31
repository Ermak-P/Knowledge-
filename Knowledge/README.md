# Knowledge — shared SQL Server knowledge service

Knowledge stores reviewed claims and evidence, revision history, personal /
project / organization rules, Git source observations, Roslyn symbols and
relationships, Confluence documents, architecture decisions, traceability,
runtime observations and NUnit execution reports in SQL Server.

The current target is **fresh schema v8**. SQLite and earlier SQL schema
versions are not supported by this release. The server package contains only
the active SQL runtime and independent validation/source analysis. Historical
local-source files and docs are not active runtime contracts. A standalone
one-time data transfer from the old working installation will be designed
separately after the target storage model is finalized.

## Initial setup (empty database)

The operator creates the database and sets the service's `KNOWLEDGE_MSSQL`
connection string. The application does not create or drop databases.
SQL Server 2022 and Microsoft ODBC Driver 18 are qualified by CI.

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

## Verification

- Server tests: `python -m unittest discover -s tests -p "test_server*.py" -v`.
- Client tests: `cd dsh; npm test`.
- Real MSSQL integration: disposable database via `KNOWLEDGE_TEST_MSSQL`,
  independent empty bootstrap via `KNOWLEDGE_TEST_MSSQL_INIT`,
  million-record benchmark via `KNOWLEDGE_TEST_MSSQL_SCALE`.
- CI builds the external Roslyn analyzer and exercises native semantic
  indexing. Never target a real project database from these tests.

Historical documents are retained for context, not deployment instructions.
