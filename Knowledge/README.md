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

The operator creates the database using their SQL Server infrastructure and
sets the service's `KNOWLEDGE_MSSQL` connection string. The application does
not create or drop databases. SQL Server 2022 and Microsoft ODBC Driver 18
are qualified by CI.

Install Python 3.12 and the package (`python -m pip install .`). On the
server set `KNOWLEDGE_MSSQL`, plus a random bootstrap secret
`KNOWLEDGE_INIT_TOKEN` (32–256 characters) in a secure environment. The
bootstrap connection must have permission to create the kn schema, tables,
indexes and views in the designated database. Start `knowledge-server serve`
on loopback behind an HTTPS reverse proxy.

In the DSH client configure the server URL, explicit mapping of local
checkout roots to server project names, and the same bootstrap secret in
`KNOWLEDGE_INIT_TOKEN` (or a distinct configured environment variable).
Run **/knowledge-init**. This creates the entire schema in one transaction
and serializes concurrent initialization. Repeating the command does not
recreate tables or reset data. Existing older Knowledge schemas fail closed;
there is no migration or implicit repair.

The bootstrap secret permits schema creation only, not knowledge read/write
or project provisioning. After bootstrap, remove the secret and restart
with the dedicated least-privileged runtime database identity. Provision
project members separately with the trusted operator CLI:

    knowledge-server provision --organization Team --project IPM --principal Pavel --role admin

Set the generated per-user API token in `KNOWLEDGE_TOKEN` on the client.
Use `knowledge-server worker --sources sources.json` for the separate
background source/semantic worker. The worker requires an initialized schema.
Example `sources.json`:

    {"IPM":{"root":"C:/Git/IPM","ref":"refs/remotes/origin/main"}}

Use the real authoritative ref and arrange trusted Git fetches on the server.
The client cannot supply arbitrary paths or refs to a worker.

See [DSH client](dsh/README.md) for the mapping and commands. The server
provisions and revokes tokens with separate operator credentials. After bootstrap, the API and worker database roles need only the DML permissions
for their operation; do not grant them schema DDL or token management. Specific
SQL Server identities and grants will be agreed separately before deployment.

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
