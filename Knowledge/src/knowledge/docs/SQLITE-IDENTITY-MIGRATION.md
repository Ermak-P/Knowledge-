# SQLite project identity migration / Перенос SQLite при смене идентичности

This is an explicit SQLite-to-SQLite operation, not `.ai` migration, an empty
initialization, a metadata UPDATE, maintenance restore to another root, or a
replacement source scan. Codex supplies implementation/static review only.
**The owner's IPM database has not been inspected or migrated by Codex.**
Automated regressions and native Windows execution are NOT_RUN for this delivery.

## Contract and preservation rules

An identity is a hash of a normalized absolute root; the old hash cannot reveal
the old root. A connected MCP and successful knowledge_capabilities do not open
or validate the project database. Restart/registration/fresh do not fix its
recorded identity. Ordinary Store validation still requires the current identity.
Only the migration inventory validates a supplied old identity against a
recognized source; it exposes no general alternate-identity Store connection.

The first supported rule is
`canonical-and-revisions-active-control-objects-historical-v1`. Review and approve
this rule explicitly; it does **not** keep old approvals or pending work live:

| Source data | Destination / effect |
|---|---|
| records: claims/evidence/relationships | Same IDs, exact payload strings and values, confidence/provenance/lifecycle preserved in active records |
| lifecycle revisions and history | Same revision payloads, ordering, retirement/supersession and audit events; old plan references remain historical references |
| every source table, including metadata | Every original row and column mapping copied into checksummed identity_archive, including a duplicate of active-preserved rows |
| queue: pending/imported/rejected/deferred | Original IDs, payloads, dispositions and bindings accessible through identity-history; not activated in the new live queue |
| PREPARED/COMMITTED/ACKNOWLEDGED plans, receipts/reviews | Exact original values in accessible history; old approval cannot prepare/apply/acknowledge a new-root effect |
| scans, CR sessions, capture/provider/refresh/transfer receipts | Accessible original history, never resumed as current jobs or grants |
| operational current/history/events | Original intent, IDs, history and events accessible in history; no active operational extension is copied into the new environment |
| .knowledge supporting files | Entire original directory archived externally; CR artifact hashes validated; explicit discovery.json copied to staged metadata |
| `.harness/` | Outside Knowledge ownership; never copied, moved or restored |
| Provider configuration | External runtime configuration; not migrated as project data |

The active queue/plan tables deliberately start with no historical execution
authority. **This does not discard the observed 697 candidates or the one plan**:
they remain row-for-row readable through the supported history interface. Status
and export expose identity_history counts/dispositions alongside current live
data. Canonical knowledge is populated from the source, not rediscovered as
replacement facts. A backup ZIP alone is not the usable destination.

Review old pending candidates using identity-history, validate their meaning,
current evidence and expected revisions, and submit freshly reviewed proposals
with current source binding using existing Knowledge APIs. Keep old archived IDs
and decisions as audit history; do not copy SQL rows back into live tables or
reuse an old plan fingerprint. Re-enroll operational instructions through the
supported memory APIs only after reviewing their applicability/intent and
obtaining any current required execution permission. Original operational grants
and process IDs are historical data only. No model/provider change is required.

Absolute evidence references remain unchanged and explicitly unresolved: the
inventory identifies record ID/field/reference hash, without guessing an old
root or globally replacing strings. Migration does not establish freshness.
Current root-relative evidence is evaluated later by normal freshness checks;
missing/absolute/unverifiable evidence remains identifiable for reconciliation.
All discovered metadata artifact paths have a path-to-archive mapping and content
hashes. CR supporting references require actual existing matching bytes; missing
or inconsistent artifacts block. External source references are not read as an
unrestricted filesystem backup. Archived process/configuration paths grant no
permission to execute or control the resources they name.

Unknown user tables/metadata extensions, modified Knowledge DDL/constraints,
unknown scan extractors, inconsistent revisions/receipts, and unresolved transfer
state block. This version does not accept a second identity relocation of an
already migrated store: its migration extension is an explicit unsupported source
until a separate supported rule is implemented. It never silently omits it.
Nonempty/empty `.ai` input also requires separate explicit resolution; this
operation does not combine two different source contracts automatically.

## Quiescence, backup, staging and recovery

Stop old MCP clients and detached Knowledge workers through their normal
interfaces. Do not kill unrelated processes. The implementation takes the
participating execution lease, exclusive maintenance gate and SQLite reservations;
pending process specifications are handled by existing maintenance coordination.
An open native Windows handle can still make rename fail: the fence remains and
recovery is required. Arbitrary programs ignoring Knowledge coordination are not
made safe by a SQLite identity hash; keep old versions and direct SQL writers
quiescent throughout preview/apply/recovery.

The workspace must be new/absent, private, outside the project, with an existing
parent on the **same volume**. It contains:

* source.sqlite3: SQLite backup-API snapshot, validated under the old identity;
* physical-knowledge and physical-manifest.json: pre-release
  physical files, including WAL/journal bytes, excluding coordination lock files;
* staged: new database before publication;
* knowledge-original: original Knowledge data after cutover;
* rolled-back-new if a published destination is rolled back.

The API snapshot is the consistent SQLite backup; raw main/WAL copies alone are
not presented as a safe database backup. Nonempty rollback journals block before
the migration opens writer reservations: resolve with the original runtime's
supported recovery, never delete a journal. SQLite may checkpoint when normal
reservations close; pre-release physical bytes and the consistent snapshot remain
retained separately. No source SQL row is updated during migration.

Preview binds source schema, every table's columns, count and an incremental digest of the ordered row hashes,
logical snapshot identity, old/new identities/root, artifact hashes/locations,
workspace/staging/original paths, rules and collision policy. Apply recomputes the
preview, checks the exact approval, validates backup and staged state and compares
active row digests and every archived row before publishing. Unknown/inconsistent
data fails closed. Input/state/artifact changes require a new preview; counts
alone do not prove preservation. The former 128 MiB database/WAL/aggregate limit is removed. Inventory and archive
iterate one logical SQL row at a time; SQLite uses a bounded page cache and
file-backed temporary sorting, the backup uses page batches, and physical file
hashes use streaming reads. New manifests store a count and SHA-256 seal per
table instead of every row hash; existing version-1 archives and in-flight
version-1 migration/rollback journals remain explicitly supported. Validation
still needs the active canonical model, compact ownership indices and the
largest individual logical payload/scan in memory (not a fixed total RAM cap).
A migration estimates free disk space from physical and decoded logical bytes;
large compressed rows and archived copies may expand the disk footprint.
Disk errors or interruption before publication leave the original intact.

Metadata types share a registry with repository enrollment. Successfully or
unsuccessfully verified remote checks (`primary-remote-check-v1`), last fetch,
repack observation and other host-local scheduling state are archived, never
reused as fresh checks after relocation. The repository history anchor is
retained. Invalid known values and unknown extension keys fail closed.

The journal lives at `<root>/.knowledge/maintenance/identity-<transaction>.json`. BUILDING records
prepublication progress; PREPARED plus active.json fences cutover. Publication
renames original directories into the external workspace and staged .knowledge
into place. Under the fence, the published store validates before COMPLETED is
recorded and the fence removed. Original plans and grants are never re-signed.
Before a fence, a failed build leaves the original state valid and a recovery
journal. During cutover, ordinary operations are fenced. Recovery rolls back
incomplete cutover deterministically; completed recovery only validates/clears
its own fence. A mismatched fence/intervening destination write blocks recovery.

Repeat apply of an already completed exact preview returns already-completed
after current identity/archive validation. Another preview/source/root cannot
reuse its approval. Completed rollback requires a separate rollback preview and
its exact approval; it refuses new metadata/database writes after migration.
After fresh scans/new decisions, keep those writes and use a separately reviewed
recovery plan rather than forcing this immediate rollback. No database merging,
marker deletion, file-hash patch or SQLite repair is part of the runbook.

## Interruption and rollback commands

```powershell
& $Runtime -I -X utf8 -m knowledge.core.maintain_cli status --root $Project
# Read identity_transactions / active fence; choose the reported transaction:
$Txn = 'REPORTED_32_HEX_TRANSACTION'
& $Runtime -I -X utf8 -m knowledge.core.maintain_cli identity-recover --root $Project --transaction $Txn
```

For an incomplete migration this restores the original directories and validates
the old snapshot. The old identity mismatch is then expected again; no empty DB
was initialized. Completed recover validates the completed destination and never
replays its old plans. Normal maintain_cli recover also recognizes an active
identity fence; BUILDING without a fence uses explicit identity-recover above.

Immediately rolling back a completed, unchanged migration is a separate approval:

```powershell
$Raw = & $Runtime -I -X utf8 -m knowledge.core.maintain_cli identity-rollback-preview --root $Project --transaction $Txn
$Rollback = $Raw | ConvertFrom-Json
if (-not $Rollback.ok) { throw 'Rollback blocked; do not overwrite intervening data' }
$Rollback.fingerprint
# Present the concrete rollback preview; wait for explicit owner approval.
$RollbackApproved = 'EXPLICITLY_APPROVED_ROLLBACK_FINGERPRINT'
& $Runtime -I -X utf8 -m knowledge.core.maintain_cli identity-rollback --root $Project --transaction $Txn --approve $RollbackApproved
```

Keep all backup/workspace/journal files until the owner's retention decision.
Do not delete active.json, journals or WALs to unstick recovery. On a conflict,
retain both states and report the exact code/path/transaction privately.

## Required local final report / Итог локального агента

Report actual old/new identities and root, exact approved source/fingerprint,
all active and archived table counts/digests (including the incident baseline
1394 records / 697 candidates / 1 plan or an explicitly revised snapshot),
lifecycle/queue/receipt preservation, unresolved evidence and re-enrollment,
backup/original/raw-copy locations, integrity/staged/product validation results,
transaction and rollback command. Distinguish migration success from semantic
reconciliation and later separately approved candidate application. Never state
that Codex migrated the private database remotely.

When the source has no revision tables, the destination initializes them only after verifying identical historical canonical rows; original tables remain sealed in the identity archive.
