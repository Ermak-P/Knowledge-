> Historical design notes. Not current setup or migration instructions; see [README](../README.md) for the SQL Server-only release.

# Large Knowledge stores: retrieval, audit, and physical compaction

## Runtime behavior

- DSH starts a root turn without Git, Discovery or automatic context retrieval.
  Project-data access retrieves active knowledge through readonly tools and
  separately loads bounded user rules, without waiting for candidate-only
  Discovery. Discovery runs during eligible technical learning after actual
  source reads or explicit maintenance. The actual context result is reused.
- Readonly canonical retrieval checks canonical records, revision ownership,
  committed/acknowledged plans and their candidate bindings and receipts.
  Unrelated pending candidates, prepared plans and capture/refresh audit rows
  are not decoded by canonical retrieval. Plan membership is indexed within
  the current transaction; no ownership checks are removed. Full store validation, export,
  mutations and explicit maintenance retain the full audit and SQLite checks.
  A successful readonly answer is not a certification of every historical row.
- Discovery with unchanged primary source skips extraction. When a previous
  scan contains gaps, a new full scan can reuse exact hash-, configuration- and
  partition-bound C# observations; changed files and unverified paths are
  processed again. The original extraction limits, gap reporting and approval
  policy remain intact. An incomplete scan cannot authorize retirement.
  Readonly identity verification extracts only the code formats that emit
  observations; other files are still inventoried and direct evidence is
  checked. Byte-proven UTF-8 CRLF-to-LF equivalents can reuse lexical cache
  entries while retaining raw working-tree evidence hashes.
- Historical candidates keep their IDs, status and contents. Primary refresh
  links distinguish pending audit predecessors from the unreplaced pending
  candidates. Active proposal equivalence no longer groups old pending versions.
  Storage statistics expose both counts, even without SQLite's optional dbstat.
- New large queue, plan, terminal scan, observation receipt, history and cache
  payloads use checksummed, lossless compression when it saves space. Equivalent
  source-bound refresh candidates and repeated observation receipts can share
  a content-addressed compression dictionary. The original logical JSON bytes,
  hashes, approval fingerprints and audit links are unchanged.

## Existing stores

No automatic destructive cleanup or rebuild is performed. Upgrade **all**
Knowledge Python consumers before using the new backend against an existing
store. New compressed cells are SQLite BLOBs: older Knowledge versions and SQL
JSON functions cannot read them as plain JSON. Use Knowledge export for logical
data, and SQL `length(CAST(payload AS BLOB))` for physical byte counts.

Stop DSH and other writers. Make a separate, verified SQLite backup with the
SQLite backup API, keeping enough disk space for the backup and VACUUM temporary
files. Do not copy the live database while a writer is active. Test the upgraded
runtime and preview on a separate copy first.

In native DSH, `/knowledge-update` explicitly authorizes a lossless repack plus
VACUUM after discovery, interrupted-commit recovery and candidate import.
A successfully completed lossless repack issues a small authenticated
maintenance proof in the local user's disposable read-cache directory. The
next update can skip selection/rewrite only if the raw SQLite rows (including
payload encoding, pending data, history, schema and project identity), installed
validator/codec release and live repository binding still match, integrity_check
passes, and there are no free pages to reclaim. Only the two live remote-fetch
observations are excluded from the raw digest; their shape is checked separately.
Neither an unchanged Git SHA nor a database-local marker can authorize skipping.
A missing, invalid, oversized or changed proof falls back to full compaction.
Discovery and import/recovery always run before this check.

The command reports `storage.state`, `storage.reason`, byte counts and
`timings_ms` for discovery, import/recovery, storage and projection; full
compaction includes validation, selection, rewrite/integrity and VACUUM timings.
No historical rows are deleted. To always calculate and apply the exact
selection under the exclusive maintenance lease, use
`/knowledge-update --force-repack` in DSH or
`knowledge manual-update --root <project> --force-repack` in the CLI.
For a manually reviewed preview-only workflow use the commands below.

From the installed, upgraded Python environment:

```text
knowledge-maintain storage --root <project>
knowledge-maintain storage-repack-preview --root <project> --vacuum
```

The preview is read-only. It reports a per-table payload-byte estimate,
new dictionary cost, and the exact selection fingerprint. It does not promise
an equal reduction in allocated pages. Save only the returned `preview` object
as UTF-8 JSON (no BOM) and use the returned `fingerprint` as the approval:

```text
knowledge-maintain storage-repack --root <project> --input <preview.json> --approve <fingerprint>
```

The explicit apply recalculates the selection under the exclusive maintenance
lease and rejects stale approval. It compresses only cells that become smaller,
verifies exact decoded text after each rewrite, and runs SQLite integrity_check
before commit. If approved by the preview, VACUUM runs after commit to return free
pages; disk size is reported before and after. A VACUUM failure after commit does
not roll back the already committed lossless rewrites. Rerun preview and approve
another vacuum if necessary.

The operation does not discard historical plans, receipts, scan history, or
superseded queue rows. Optional existing `plans-preview` and `plans-clean`
retention remain separate approval workflows and are not invoked by repack.
A full validation and repeat the original retrieval/Discovery workloads after
the operation are recommended. Keep the backup for rollback to older runtime.
