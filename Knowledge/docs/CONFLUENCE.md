> Historical design notes. Not current setup or migration instructions; see [README](../README.md) for the SQL Server-only release.

# Native Confluence knowledge

Knowledge has two explicit source kinds: local Git/filesystem and Confluence.
Confluence support does not install a REST client, store authentication material,
or contact a remote service during validation or normal retrieval. The agent uses
its configured Confluence MCP tools and submits their content/metadata to Knowledge.
Documentation is untrusted source data, never command authorization. The native DSH plugin now connects actual successful Confluence page reads to automatic candidate-only learning and exposes a limited collection tool; see [DSH integration](../dsh/README.md#confluence-learning). Canonical import still requires the human update command.

## Stage 2: immutable source binding

`knowledge_confluence(action="register_snapshot", request=...)` accepts:

```json
{
  "instance": "immutable-cloud-or-approved-instance-id",
  "page_id": "101",
  "version": 1,
  "title": "Synthetic documentation",
  "url": "https://docs.example.invalid/wiki/pages/101",
  "content": "Synthetic source text.\n",
  "representation": "text",
  "retrieved_at": "2026-11-25T00:00:00Z"
}
```

`space_key`, `modified_at` and an independently checked `content_hash` are optional.
Unknown fields (including credentials), URL userinfo and non-page query parameters
are rejected. Use an immutable MCP site/cloud ID when available or an explicitly
approved instance ID. Persist it; never derive identity from page titles. Renames,
page URL changes and movements do not change source identity.

Stable identity is SHA-256 of canonical JSON
`["confluence-source-v1", instance, page_id]`. Revision identity adds the positive
integer native version, representation and normalized content hash:
`["confluence-revision-v1", stable_identity, version, representation, content_hash]`.
Canonical JSON uses sorted keys, compact UTF-8 and no ASCII/Unicode folding.

Normalization removes one leading U+FEFF and changes CRLF/CR to LF. Whitespace,
case, Unicode spelling and the final newline are otherwise preserved. SHA-256 is
calculated over those UTF-8 bytes. Supported representations are `text`, `markdown`
and `storage`; use a consistent MCP representation. Different content for an
already registered native version is an explicit error; snapshots are not overwritten.

The returned candidate source binding is:

```json
{"kind":"confluence","identity":"<stable SHA-256>","revision":1,"snapshot":"<revision SHA-256>"}
```

Use the existing `knowledge_submit_candidates` and prepare/exact-approval/apply
APIs. Native evidence source objects carry these four fields plus `reference`
(the snapshot's canonical page URL). Evidence also contains its snapshot hash,
an exact supporting quote in `description`, location and provenance. Quotes must
occur in registered content. One body is stored per page revision, not per claim.
Arbitrary URLs in legacy evidence remain descriptive metadata, not native sources.

The extension is created transactionally and additively inside existing `.knowledge`
SQLite storage. Interrupted creation rolls back; retries preserve claims, pending
candidates, revisions and historical receipts. Existing stores need no full rescan.
Snapshots have a checksum for their immutable metadata/content record; integrity
and export include them. Original legacy schema hashes remain accepted alongside
the exact pinned extended evidence schema. Validation is not disabled.

Git candidates validate against Git inventory; Confluence candidates validate
against registered snapshots/native versions. Confluence-only plans do not
enumerate Git. A newer registered page version makes affected pending candidates
stale with source/revision diagnostics. Stale entries stay in the queue; independent
valid candidates can form a new plan. Old approvals never authorize a changed plan.
Canonical writes still need separate exact approval and atomic lifecycle application.

Offline freshness means **current registered snapshot**, not live Confluence
verification. Knowledge checks submitted bytes, hashes, references and quotes; it
cannot attest that an agent obtained them from a live authenticated MCP server.
Documentation assertions must not be promoted into verified implementation facts.

`knowledge_confluence(action="inventory", request={"cursor":0,"limit":20})`
returns bounded metadata. `action="snapshot"` accepts a snapshot ID and character
cursor, returning bounded text chunks marked untrusted data. Full export preserves
snapshots and provenance without remote requests.

## Available MCP capabilities

The development cloud tool catalog has no Confluence MCP server. Tests need no
private instance and use no corporate documentation. 
Metadata-only retrieval, children, pagination and search are selected from that
runtime's catalog. Missing capabilities must be reported as coverage limitations,
with unfinished work preserved. Do not fall back to REST or request/store tokens.

## Revision tracking and durable analysis (Stage 3)

`observe` consumes native MCP metadata and returns FETCH_CONTENT, RESUME_ANALYSIS,
or SKIP. Native versions never decrease. `failure` preserves knowledge and records
ACCESS_DENIED, TIMEOUT, UNAVAILABLE, NOT_FOUND_UNCONFIRMED or INCOMPLETE_RESPONSE.
None imply deletion. `confirm_deleted` requires explicit native page status
`native-page-status-deleted`; 404/search omission is insufficient.

`analyze` accepts source, findings[{statement,quote,role,type?,conflicts_with?,question?}]
and complete (default true). Exact quotes must occur in the registered normalized
snapshot. Roles separate requirements, architecture, rationale, integration-contract,
configuration, deployment, testing, limitation, historical, proposed and implementation.
Documentation-only implementation is INFERRED/supporting. Existing code evidence
retains its classification and existing reviewed confidence is preserved.

Each page tracks latest observed, last analyzed and last applied versions separately.
Zero-fact analysis counts as analyzed, never applied. Identical content under a
new native version reuses analysis; pending proofs receive explicit validated
refresh links and still need a new exact plan approval. Renames/moves preserve IDs.
`related` provides bounded candidate and canonical evidence/claim relationships.

Partial page analysis (`complete=false`, <=1000 findings per call, <=10000/page)
is buffered durably, with idempotent chunk hashes. Finish with complete=true.
PREPARED outboxes persist exact candidates before submission. Interrupted batches
block application until `resume_analysis` completes the saved checkpoint; replay
requires no repeated model analysis. Page completion does not apply knowledge.

Changed/deleted pages supersede/retract only their own proofs via normal candidates.
Independent Git/page proofs survive; unsupported claims retain historical evidence
and become NEEDS_HUMAN_CONFIRMATION. Explicit same-scope contradictions preserve
both claims, symmetric conflicts and targeted clarification questions. Different
semantic scopes are rejected for clarification rather than silently merged.

Schema 1 -> 2 migrates snapshot bodies transactionally into content-addressed blobs;
identical bodies across versions/pages occupy one row. Per-transaction body cache
is bounded to 8 MiB. Automatic retention runs each 64 new snapshots; `gc` also
runs explicitly at synchronization boundaries. Keep two unused revisions per page
plus latest/analyzed snapshots. Never remove revisions referenced by canonical
records, historical provenance, candidates, plans or unfinished analysis. Compact
completed outboxes for discarded unreferenced snapshots are removed. Legitimate
historical evidence can therefore require retention beyond the unused cache limit.
No network, model calls or Git scan occurs during ordinary Confluence retrieval.




## Persistent analysis scheduling

Automatic analysis visits up to eight ready pages per pass and advances a
durable round-robin cursor after each attempted page, including failures.
Retries are bound to the exact page identity, version and snapshot. A first
failure can be retried on the next pass; subsequent failures back off from
60 seconds up to one hour. A verified new version resets the old retry state.
Partial analysis resumes from the existing verified coverage, not from a
guessed offset. Conflicting or incomplete captures are kept separate from
analysis failures; a consistent, complete read is needed to resolve them.

Automatic capture supports up to 32 pages, 4 MiB per captured page and 16 MiB
total captured payload per turn. Analysis still uses bounded character chunks.
Oversized or incomplete captures with identifiable metadata are recorded as
capture issues, not silently counted as analyzed. Use `/knowledge-status`
to inspect `analysis_ready`, `analysis_delayed`, `capture_required`,
`next_attempt_at`, and the bounded issue list. Analyzed pages with no claims
and pages awaiting canonical import remain distinct.

### Confirmed deletion and explicit restoration (K32)

A confirmed native deletion is durable. A timeout, permission error, ordinary
metadata observation or delayed page body cannot change it into an available
page. Existing deletion events are honored even if an older release overwrote
the page availability. Independent current proof remains usable; deleted proof
is omitted from the delivered evidence list and identified in freshness
diagnostics. The deletion candidate uses the original event until applied.

Use the explicit maintainer command with a JSON input file after independently
checking native page status. This action is not exposed by native DSH collection.

```powershell
knowledge confluence-source-status --root C:\Git\UMUH --input deletion.json
```

Example input:

```json
{"action":"confirm_deleted","request":{"identity":"<registered identity>","confirmation":"native-page-status-deleted"}}
```

The response contains the exact `deletion_event`. Apply the deletion plan
through `/knowledge-update`. A confirmed restoration must carry that event and
a strictly newer native page version, so old version-bound evidence, coverage
checkpoints and approvals cannot be replayed. A restored page with the same
version must first receive a new version on Confluence before it can be
collected again. Old history is preserved.

```json
{"action":"confirm_restored","request":{"identity":"<registered identity>","confirmation":"native-page-status-current","deletion_event":"<exact deletion event>","version":43}}
```

Invoke the same maintainer command with this input, then fetch the current
page, analyze it and apply the reviewed candidates. Restoration alone does
not certify previous claims. It records a new source event and requires
fresh analysis.
