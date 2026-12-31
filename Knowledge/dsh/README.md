# Knowledge for DeepSeek Harness

This client requires the shared Knowledge SQL Server service; no local
Python subprocess, workspace database, or SQLite fallback is used.

Configure:

    serverUrl: https://knowledge.example.internal
    serverProjects:
      C:/Git/IPM: IPM
      C:/Git/UMUH: UMUH
    serverTokenEnv: KNOWLEDGE_TOKEN
    serverInitTokenEnv: KNOWLEDGE_INIT_TOKEN
    contextTimeoutMs: 5000
    initTimeoutMs: 1800000
    semanticLearning: true

The mapping must contain real local checkout paths and matching server
project IDs. HTTP is accepted only on loopback. Keep tokens out of plugin
configuration and version control.

- /knowledge-init: register the approved project and owner, create the full
  schema if absent, index trusted Git sources and the configured Roslyn
  solution, and wait for readiness. Repeating the command resumes outstanding
  jobs or returns ready without duplicating data. No upgrade or overwrite.
- /knowledge-status: status for the current authenticated project.
- /knowledge-update: queue trusted Git source refresh.
- /knowledge-semantic-refresh: queue Roslyn analysis.
- /knowledge-confluence: inspect registered documents; optional
  serverCollectConfluence enables deliberate page capture from native MCP.
- /knowledge-learning-retry: retry the private durable delivery outbox.

For the first enrollment, set a randomly chosen user token (32–256
characters) and the separate operator token. The server must have an approved
source/owner mapping and the worker running (`knowledge-server serve --sources
sources.json`). Normal contributors can rerun initialization without the
operator token. A timeout/cancellation stops the wait, not the shared indexing
job; rerun the command to resume. After initialization remove the bootstrap token.
Ordinary readers and
contributors use their own API token. See the [service README](../README.md)
for provisioning and configuration. Failed server calls never fall back to
a local database.

Only the durable delivery outbox is written on the client; it is not a
second knowledge database. Server-side source/revision checks, independent
review and project isolation determine what becomes durable knowledge.
