# Knowledge consumer access and maintenance

## Runtime and access

Use Python 3.12 and the standard package installation described in the project README. DSH is the supported agent host. Use the single MCP with `--root` and explicit `--mode maintainer --state-dir` for mutation-capable operations. The default is readonly; see the README for state directory and provider configuration. The consumer catalog includes context, claims, evidence, instructions and capabilities. The backend denies write operations in consumer mode.

For a shared database, give consumers read permission on the project database
and control lock plus traversal permission on their parent directories. Allow
source reads where consumers need evidence freshness. Keep write permissions on
the database, project artifacts, and the maintainer installation restricted to
maintainers. Consumers must resolve the project at the same absolute path as
the recorded project identity. The consumer opens SQLite with `mode=ro`. Use
the default rollback-journal store or a consistent SQLite snapshot. Consumer
connections refuse WAL databases because SQLite may create sidecars or update
shared-memory state even under a read-only connection. Installation mode applies
to Knowledge's interfaces. OS permissions govern direct file access.

## Move existing project runtime paths

| Previous project path | Current project path |
| --- | --- |
| `.knowledge/store.sqlite3` and SQLite sidecars | Same path |
| `.maintenance/` | `.knowledge/maintenance/` |
| `.harness-writer.lock` | `.knowledge/locks/.harness-writer.lock` |
| `.knowledge-control.lock` | `.knowledge/locks/.knowledge-control.lock` |
| Initialization and import staging directories in the project root | `.knowledge/tmp/` |

Knowledge retains the stable project writer lock path to preserve coordination. Knowledge's ordinary
transactions take the control lock in shared mode. Maintenance takes the writer
lock before the exclusive control lock. Knowledge does not acquire the legacy `.harness/` metadata lease. Machine worker diagnostics live in per-installation state outside the
project. Shared Knowledge continues to use its existing storage directory.

1. Stop all Knowledge and Harness processes for the project, including detached
   scan and plan workers. Upgrade every runtime that can access the project.
2. Run `knowledge-maintain runtime-migrate --root /path/to/project --offline`
   using the maintainer runtime. A busy legacy lock or conflicting maintenance
   directory causes a refusal with the original data preserved. Retry the
   command after resolving the reported blocker.
3. If migration reports a maintenance recovery fence, finish it with
   `knowledge-maintain recover --root /path/to/project` before resuming writes.
   Restart the upgraded clients after migration succeeds.

The migration preserves the existing database and does not require a full scan.
Run the cutover offline because older runtimes can recreate the old lock files
after a move. An upgrade leaves project paths alone until the offline operation.
Initialization and migration use the repository-local Git exclude file to keep
`.knowledge/` out of Git without editing tracked ignore rules. Source discovery
excludes runtime data even when the discovery policy includes hidden paths.
Content-addressed CR receipts retain their existing evidence verification path.

## Review plan retention and reclaim SQLite space

Run the CLI with the same Python runtime that writes the database. `storage`
reports SQLite file size, allocated bytes, free pages, and payload bytes by
record or plan status. Builds with SQLite `dbstat` also provide page counts
for tables and indexes.

```sh
knowledge-maintain storage --root /path/to/project
knowledge-maintain plans-preview --root /path/to/project --keep-recent 2 --older-than-days 30 --compact-receipts --vacuum
knowledge-maintain plans-clean --root /path/to/project --input reviewed-preview.json --approve 'sha256:<fingerprint>'
```

Save the exact `preview` object from the second response as
`reviewed-preview.json`. Review the listed fingerprints and use the response's
exact approval fingerprint. The report gives payload bytes eligible for
reclamation. Use the before and after file sizes to measure actual disk
reclamation.

Retention considers prepared plans invalidated by canonical changes and
superseded preparations in the same preparation series. It keeps the current
preparation for each series, all committed plans awaiting acknowledgment, and
all acknowledged plans. Undated obsolete legacy plans are eligible only with
`--include-undated`. Same-base preparations from before tracking began stay
until their canonical base is obsolete. The policy runs only when explicitly
approved. Cleanup uses the project writer lock, the existing maintenance gate,
and one SQLite transaction. A repeated approval can finish an interrupted
cleanup or optional vacuum. While the exclusive maintenance gate is held, new
consumer queries can receive a busy response and retry after maintenance.

Knowledge verifies both legacy full receipts and compact references to the
same canonical plan fingerprint. New commits write references, and the
optional maintenance compaction rewrites eligible acknowledged legacy
receipts in place. Plans and receipts stay in the same database. Back up the
database before downgrading to a runtime that only supports full receipts.
Restoring a pre-upgrade backup restores its earlier canonical state, so
retain the current database if it contains subsequent changes.

Knowledge maintenance does not back up, restore or migrate `.harness/`. Finish any unfinished combined legacy transactions using the archived runtime before upgrading. The old Harness index commands are removed.

Automatic capture from the old Harness is not supported. Use explicit full or incremental scans. Convert any old external candidate queue using the archived runtime before migrating `.ai`; the current migration reads only `.ai`.

## Passive instructions and retired interfaces

`knowledge memory-teach` accepts explicit user-authored text and optional declarative preserve-format bindings. The DSH tool `knowledge_instructions` reads those records; it grants no execution or resource startup permission. `memory-ingest`, `memory-rebind`, Docker/Kafka procedure templates and protocol probes have been removed. Historical operational records remain readable and their seals are checked. Historical transfer records are validated and listed by `memory-inspect`. The `memory-transfer-recover` route is removed; resolve incomplete historical transfers with the archived runtime before upgrading. The old scan command aliases and standalone worker command interfaces are removed; use `knowledge_scan` for the durable DSH workflow or `knowledge scan` for explicit synchronous operator use. Restart MCP and workers after installing updated source.

Historical execution events and transfer records remain in SQLite and are validated, but lookup/inspection no longer reconstructs execution signals or binding state. Only user instructions participate in passive lookup; old observed experience candidates remain in inspection/history.
