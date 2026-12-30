# Knowledge

Project-local evidence-backed knowledge (Python 3.12). DSH is the supported agent host.

## Layout

- `src/knowledge/core/`: storage, retrieval, source discovery, Confluence, change reviews, maintenance and CLI.
- `src/knowledge/adapters/dsh/`: single stdio MCP server for DSH.
- `dsh/`: standalone native DSH 0.3 lifecycle plugin; no dependency on DSH-Harness.
- `src/knowledge/adapters/opencode/`: reserved namespace, no implementation or support.
- `src/knowledge/schemas/`: packaged data contracts.
- `tests/`: functional regressions (`test_*.py`) and opt-in load checks (`load_*.py`).

Core must not import adapters. Adapters may depend on core. No custom installer.

## Development

From this directory in a dedicated Python 3.12 virtual environment:

```sh
python -m pip install -r requirements-dev.lock
python -m pip install --no-build-isolation .
python -m unittest discover -s tests -v
```

Run the separate load suite explicitly: `python -m unittest discover -s tests -p "load_*.py" -v`. This includes the 1,000-page inventory, large snapshot cache, transaction-validation reuse, worker process counts, and source-walk checks. CI executes this suite separately from functional tests.

Functional tests cover public behavior and durable recovery; schema corruption, graph integrity, source drift, and exact approval remain mandatory. Internal call counts are not part of the functional contract. The public commands remain `knowledge`, `knowledge-mcp`, `knowledge-maintain` and `knowledge-update-cr`.
In DSH, use the [standalone native Knowledge plugin](dsh/README.md) without a project path or separate MCP registration. For other MCP clients, launch the fixed-root read-only server with `knowledge-mcp --root <project>`, or invoke `python -m knowledge.adapters.dsh.mcp --root <project>` with the same Python environment.

For maintenance, explicitly select a separate existing state directory (outside the project):

```sh
knowledge-mcp --root /path/to/project --mode maintainer --state-dir /path/to/knowledge-state
```

Readonly is the default. The project root and mode cannot be changed by MCP requests. The state directory stores durable scan and plan jobs. It needs no installer manifest or release pointer. To use semantic candidate submission, create `config/provider.json` in the state directory with `{"provider":{"endpoint":"http://127.0.0.1:9931/v1/chat/completions","model":"local-model","evidence":"live"}}` (replace endpoint/model with the actual provider). Lexical scans and ordinary plans do not require a provider. Existing installer state is deliberately refused; preserve it separately and do not copy its old approval receipts into the new state directory. Real DSH acceptance remains pending.

Original host commands and legacy integration tests remain in `../old/`. Full integration parity is not established.

## Retrieval quality and DSH acceptance

Run the deterministic bilingual retrieval regression with the ordinary functional
suite. To evaluate an actual migrated project against human-reviewed expected
claim IDs (without modifying its database):

```sh
python tests/test_retrieval_eval.py --root /path/to/project --cases /path/to/cases.json
```

The cases file is a JSON array of objects with `task`, `expected` (nonempty
claim IDs) and optional `required` (critical IDs within expected). Use the same
case set and database snapshot before and after a change. The report includes
Recall@5/10, Precision@5, missed required IDs, an estimate of tokens spent on
irrelevant claim records, and latency. Synthetic regression cases are not
production IPM ground truth. The local project database and human-reviewed
answers are required for an actual IPM baseline. FTS5/embeddings are not a
second production retrieval path; evaluate any replacement before adopting it.
Add `--compare-fts5` to compare lexical ranking against a temporary in-memory
BM25 index over the same active records (requires SQLite built with FTS5).
This measures ranking separately from graph closure and context delivery;
index build time is reported separately. It never writes a persistent index.

For real DSH 0.3 acceptance, register the documented readonly stdio MCP on
a test project, then use an actual agent session to retrieve a known current
claim and evidence; edit its supporting source and repeat the query in the
same session (the stale claim must be withheld). Restore the source. Compact
and resume the session, verify that claim/evidence IDs can still be resolved,
and confirm readonly tools do not allow writes. Cancel an active request and
verify the host and subsequent queries recover without a database change.
Record DSH build, project revision, observed tool responses and cancellation
result. Python stdio tests cover the backend contract, not DSH host acceptance.

## Optional native C# navigation

Reuse the DSH `lsp` tool for definitions, implementations and references.
Pass resolved repository-relative C# paths as optional `source_paths` to
the existing `knowledge_context` MCP tool; optional `#L42` anchors match
exact stored Evidence locations. Current evidence matches are ranked without
a second index. See [the MCP contract](docs/KNOWLEDGE-MCP-CONTRACT.md)
for source review, scope and fallback rules. Standalone Discovery remains
lexical and partial: no LSP absence or navigation result authorizes retirement
or automatic promotion of a claim.

## Engineering knowledge (K17–K21)

See [engineering knowledge operations](docs/ENGINEERING-K17-K21.md) for evaluated Roslyn indexing, impact analysis, NUnit observations, Confluence traceability, and versioned architecture decisions.

See also [K22–K28 operations](docs/ENGINEERING-K22-K28.md) for the temporary branch overlay, context delta, domain dictionary, eval, architecture map, runtime observations and gaps.

## Maintenance boundary

See [large Knowledge stores and lossless storage repack](docs/KNOWLEDGE-STORAGE.md) for scoped retrieval, compressed storage compatibility, preview, approval and safe backup.

The [SQLite identity migration guide](src/knowledge/docs/SQLITE-IDENTITY-MIGRATION.md) is the single documentation source, also included in the installed package. The original documentation path links to it.

Knowledge backups, restores and identity migration operate only on `.knowledge/`. They never migrate or archive `.harness/`. Legacy combined backups and unfinished combined maintenance/identity transactions require the original archived runtime; finish them before upgrading. Old Harness journal index commands are no longer supported.

Legacy automatic capture and external Harness candidate queues are not supported. Before migrating an old `.ai` store, use the archived runtime to convert any external queue losslessly into `.ai/state/candidates.json`. Historical receipts already stored in Knowledge remain valid. Current Discovery still seals positive observation receipts during incomplete scans; these do not authorize negative coverage or automatic retirement.

## Current feature boundary

Use the native DSH plugin command `/knowledge-confluence` to study external pages and collect candidates, and `/knowledge-init` and `/knowledge-update` for database initialization, verified candidate import and lossless compaction. Routine updates skip redundant physical maintenance only on an authenticated unchanged-storage proof; use `/knowledge-update --force-repack` to always compact. By default, native DSH context schedules refresh of a stale verified primary snapshot or publication of its eligible lexical candidates in a project-scoped background job. The agent keeps working; a later matching step or explicit read receives verified context. The foreground context deadline defaults to five seconds (`contextTimeoutMs`), with a partial result on timeout. The context request is independent of agent lifecycle roles. It does not run a general import, apply pending human decisions, or compact the database. Native DSH also schedules background checks of the configured remote on demand (15-minute default, `remoteCheckIntervalMs: 0` disables the remote check) and reuses an authenticated, disposable native read projection across worker restarts. Explicit maintenance primes it; `knowledge prime-context --root <project>` prepares an existing store without importing candidates. The cache is outside the project in the current user profile; it is not authoritative. Context diagnostics explain withheld matches and separate registered Confluence text from inferred summaries and implementation proof. Set `autoUpdateOnStale: false` for manual-only maintenance. Use the DSH MCP for durable scanning, diagnostics, candidate submission, plan preparation/application, Confluence and change review. The operator CLI retains `scan` for synchronous maintenance/debugging, but the old `knowledge-init`, `knowledge-candidates-update`, `knowledge-candidates-push` aliases and standalone `project_commands` / `auto_init` command-line entry points are removed. Runtime source and schema identity is cached while the file inventory and file metadata are unchanged; restart the MCP after changing installed code.

Operational memory is passive: explicit `memory-teach`, lookup, inspection, history and retirement remain available. No Docker/Kafka probes, automatic message ingestion, new execution bindings or recovery grants are provided. Existing instruction history and stored receipts are preserved; historic procedure bindings are not exposed as executable instructions through MCP. Complete pending legacy executable instruction transfers with the archived runtime before upgrading. Historical transfers are inspected and validated only; no transfer can be created or resumed through current interfaces.

SQLite record validation checks the pinned package schemas and the record graph directly in memory. The `.ai` migration still verifies its source layout and schema compatibility. Context delivery supports the compact representation only. All current writes use the revision-aware batch contract and the same pinned schema set through `validation.py`. MCP advertises only the writable plan format; persisted historical markers and receipt hashes remain unchanged. Historical payloads are validated only for inspection and migration. Execution telemetry remains historical data, not a reconstructed instruction state.

The maintenance modules are intentionally retained: `confluence_command.py` owns scoped, resumable collection work exposed by MCP; `plan_storage.py` owns approved plan retention and receipt protection; `runtime_migration.py` resolves the offline legacy-layout fence without overwriting user data. These are not obsolete installer routes.

## Single candidate contract

New databases initialize the revision, scan, review and receipt tables atomically. Submit only `batch` candidates with `operations`, `reason`, `source` and the existing numeric format marker `version: 2`; there is no add-only working mode. Use `add`, `update`, `retire`, `supersede` and `reactivate` operations. `knowledge version` reports only this contract. The numeric format marker and the separate persisted schema/MCP protocol identifiers remain unchanged to preserve hashes and interoperability.

For an existing database without revision metadata, run the explicitly approved `knowledge upgrade-preview --root PROJECT` / `knowledge upgrade-apply --root PROJECT --approve FINGERPRINT` migration. It retains a backup and original rows. Migration from `.ai` and identity migration initialize the current tables directly. Previously stored add-only candidates and receipts retain original IDs and payloads; pending candidates are projected into reviewed batch operations in a newly prepared plan. Old uncommitted compact plans must be prepared and approved again. Existing committed plans remain recoverable after migration. A CR awaiting approval can be prepared again without discarding its answers.

Receipt validation checks the complete set of committed/acknowledged plans and the exact revision written by each current operation. Transaction-local revision reuse never bypasses write invalidation. Scan diagnostics use structured results and progress rather than synthetic stdout/stderr files.

## Automatic Knowledge in DSH (standalone plugin)

Install [Knowledge DSH](dsh/README.md) as the only Knowledge entry in the DSH
profile. It resolves the current project for every session, exposes the same
readonly tools as the original MCP connection, a bounded Confluence collection tool,
and owns Discovery, context delivery and Learning; **DSH-Harness is
not required**. Keep its former automatic Knowledge setting disabled to avoid
two owners.

The existing `knowledge scan --root PROJECT --automatic` command reads the
committed remote-default branch resolved through `refs/remotes/origin/HEAD`,
refreshing that ref when possible. It does not checkout branches or read
dirty feature sources as primary evidence. It acquires the existing project
writer lease, reuses durable checkpoints, skips identical revisions/policies,
and performs full or incremental lexical extraction as appropriate. Neither
automatic scanning nor learning applies a plan or initializes a missing store.
An absent remote-default ref is skipped; a failed fetch may use the cached ref
and reports this fact. Incomplete coverage does not prove absence.

The plugin loads advisory context on actual project-data tool access. Readonly
queries never wait for candidate-only Discovery: it runs during eligible
technical learning after native source reads, or maintenance. Native context
triggers maintenance only when its verified primary snapshot is stale (unless disabled). Plain
messages do not launch Python or Git. It uses bounded readonly `session-context` and `session-review-sources`
CLI operations and the existing `memory-learn` contract. Explicit durable
user messages retain their exact quotation and stable event identity. An
independent, tool-free review may select additional whole user quotations and
technical observations from successful native source reads whose bytes and
lines match the current primary snapshot. Observations still enter the normal
candidate approval workflow. Historical Harness learning receipts and IDs
remain valid. The configured stale-snapshot update uses the exact validated
plan workflow; Learning does not approve plans or grant executable instructions.

### Confidence, repository identity and large backups

- Technical prose from DSH's model review is a source-bound **INFERRED** hypothesis, even when the quoted line and its hash match. Default confirmed context excludes these claims. Use `--include-unconfirmed` for hypotheses. Old model claims are projected as inferred in lookup/context/status, while the original historical payloads, receipts and IDs remain intact. Deterministic lexical observations retain their existing scoped semantics. A Confluence quotation confirms document text, not a runtime implementation; paraphrases, historical and proposed statements remain hypotheses.
- Inspect model hypotheses with `knowledge lesson-review-inventory --root PROJECT`. Use `knowledge lesson-review-preview --root PROJECT --id ID --expected-revision N --decision confirm --reason "REVIEWED REASON"` (or `reject`). Inspect the returned candidate and source, then run `knowledge lesson-review-submit` with the same arguments and `--approve FINGERPRINT`. A subsequent `manual-update` imports the decision only if its revision and source still match. Rejection retires the claim; neither action erases history. The fingerprint is an exact approval, not proof that a person actually performed the review.
- Knowledge retains a verified primary-history anchor and a digest of the origin URL. Incoming Git objects are fetched into a temporary ref and checked before the tracked primary ref advances. Related feature branches and verified mirrors remain supported; unrelated repositories and rewinds of verified history are refused. Old stores with verified primary scans derive their anchor from the last verified scan. For a populated legacy Git store without one, use `knowledge repository-bind-preview --root PROJECT` and, only after checking that the stored data belongs to that repository, `knowledge repository-bind-apply --root PROJECT --approve FINGERPRINT`. This cannot reset an established binding. Back up and investigate rejected/mixed stores rather than initializing over them.
- Maintenance writes backup archive v2 using a consistent SQLite backup and streamed files, SHA-256, and ZIP64. Existing v1 archives remain readable. Verify an archive independently with `knowledge-maintain backup-verify --root PROJECT --archive PATH`. Default safety bounds are 8 GiB per member, 16 GiB total expanded/archive data and 10,000 members. Enough working disk space on both temporary and destination volumes is required; restore remains same-root/same-OS with exact approval and preserved recovery data. Publishing a backup requires a filesystem supporting hard links (e.g. NTFS).

Run the review regressions with `python -m unittest discover -s tests -p test_review_safety.py`. Set `KNOWLEDGE_BACKUP_TEST_MIB=1025` to exercise the >1 GiB backup/restore fixture; use adequate temporary disk space.


### Optional C# semantic index (K12 pilot)

The standalone Roslyn analyzer supplies exact C# declarations and a bounded
source-bound symbol graph for supported SDK-style projects on the verified
primary Git revision. It does not execute MSBuild project targets or write to
canonical knowledge. The ordinary lexical path remains available without .NET.
Build and configure the optional analyzer, then use `/knowledge-semantic-index`
and the readonly `knowledge_symbols` tool. See
[semantic index operations](docs/SEMANTIC-INDEX.md) for configuration, supported
project subset, explicit coverage limitations and qualification.

See [K42–K44 qualification and operations](docs/ENGINEERING-K42-K44.md) for large SQLite snapshots, historical capacity, evaluated graph selection and controlled DSH experiments.

See [K45–K47 trust and protocol fixes](docs/ENGINEERING-K45-K47.md) for consistent confidence, impact response budgets, and maintenance input validation.

See [K48–K54 background learning and performance](docs/ENGINEERING-K48-K54.md) for bounded Discovery, transactional reviewed admission, cache and managed background jobs.

See the [structural refactoring and verification report](docs/STRUCTURAL-REFACTORING.md) for responsibility boundaries, repeatable complexity diagnostics, and unchanged-contract checks.

### Shared SQL Server mode (preview)

For a team-owned central database, see [K66–K80 shared SQL Server mode](docs/ENGINEERING-K66-K80.md).
The remote DSH/server adapter is opt-in; the existing SQLite path is retained for migration and compatibility until production cutover gates pass.
