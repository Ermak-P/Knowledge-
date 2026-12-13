# Knowledge

Project-local evidence-backed knowledge (Python 3.12). DSH is the supported agent host.

## Layout

- `src/knowledge/core/`: storage, retrieval, source discovery, Confluence, change reviews, maintenance and CLI.
- `src/knowledge/adapters/dsh/`: single stdio MCP server for DSH.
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
For the read-only MCP, launch `knowledge-mcp --root <project>` using DSH's stdio MCP configuration, or invoke `python -m knowledge.adapters.dsh.mcp --root <project>` with the same Python environment.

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

## Maintenance boundary

The [SQLite identity migration guide](src/knowledge/docs/SQLITE-IDENTITY-MIGRATION.md) is the single documentation source, also included in the installed package. The original documentation path links to it.

Knowledge backups, restores and identity migration operate only on `.knowledge/`. They never migrate or archive `.harness/`. Legacy combined backups and unfinished combined maintenance/identity transactions require the original archived runtime; finish them before upgrading. Old Harness journal index commands are no longer supported.

Legacy automatic capture and external Harness candidate queues are not supported. Before migrating an old `.ai` store, use the archived runtime to convert any external queue losslessly into `.ai/state/candidates.json`. Historical receipts already stored in Knowledge remain valid. Current Discovery still seals positive observation receipts during incomplete scans; these do not authorize negative coverage or automatic retirement.

## Current feature boundary

Use the DSH MCP for durable scanning, diagnostics, candidate submission, plan preparation/application, Confluence and change review. The operator CLI retains `scan` for synchronous maintenance/debugging, but the old `knowledge-init`, `knowledge-candidates-update`, `knowledge-candidates-push` aliases and standalone `project_commands` / `auto_init` command-line entry points are removed. Runtime source and schema identity is cached while the file inventory and file metadata are unchanged; restart the MCP after changing installed code.

Operational memory is passive: explicit `memory-teach`, lookup, inspection, history and retirement remain available. No Docker/Kafka probes, automatic message ingestion, new execution bindings or recovery grants are provided. Existing instruction history and stored receipts are preserved; historic procedure bindings are not exposed as executable instructions through MCP. Complete pending legacy executable instruction transfers with the archived runtime before upgrading. Historical transfers are inspected and validated only; no transfer can be created or resumed through current interfaces.

SQLite record validation checks the pinned package schemas and the record graph directly in memory. The `.ai` migration still verifies its source layout and schema compatibility. Context delivery supports the compact representation only. All current writes use the revision-aware batch contract and the same pinned schema set through `validation.py`. MCP advertises only the writable plan format; persisted historical markers and receipt hashes remain unchanged. Historical payloads are validated only for inspection and migration. Execution telemetry remains historical data, not a reconstructed instruction state.

The maintenance modules are intentionally retained: `confluence_command.py` owns scoped, resumable collection work exposed by MCP; `plan_storage.py` owns approved plan retention and receipt protection; `runtime_migration.py` resolves the offline legacy-layout fence without overwriting user data. These are not obsolete installer routes.

## Single candidate contract

New databases initialize the revision, scan, review and receipt tables atomically. Submit only `batch` candidates with `operations`, `reason`, `source` and the existing numeric format marker `version: 2`; there is no add-only working mode. Use `add`, `update`, `retire`, `supersede` and `reactivate` operations. `knowledge version` reports only this contract. The numeric format marker and the separate persisted schema/MCP protocol identifiers remain unchanged to preserve hashes and interoperability.

For an existing database without revision metadata, run the explicitly approved `knowledge upgrade-preview --root PROJECT` / `knowledge upgrade-apply --root PROJECT --approve FINGERPRINT` migration. It retains a backup and original rows. Migration from `.ai` and identity migration initialize the current tables directly. Previously stored add-only candidates and receipts retain original IDs and payloads; pending candidates are projected into reviewed batch operations in a newly prepared plan. Old uncommitted compact plans must be prepared and approved again. Existing committed plans remain recoverable after migration. A CR awaiting approval can be prepared again without discarding its answers.

Receipt validation checks the complete set of committed/acknowledged plans and the exact revision written by each current operation. Transaction-local revision reuse never bypasses write invalidation. Scan diagnostics use structured results and progress rather than synthetic stdout/stderr files.

## Automatic Discovery from Harness (opt-in)

The installed Python package supports `knowledge scan --root PROJECT --automatic`.
It acquires the normal project writer lock, checks the exact source inventory
against the latest verified scan on the current branch (or the latest scanned
main baseline for a new branch), and reuses the normal durable scan checkpoints.
For a non-main checkout it also reports bounded current C# path differences
against local `refs/heads/main`, including untracked eligible sources, even
when the branch snapshot itself has not changed.
The first scan or an incompatible extraction configuration uses full coverage;
subsequent scans extract changed files and missing exact identity-cache inputs.
An identical snapshot is reported as skipped. An interrupted compatible
automatic pass can resume on the next invocation. No implicit initialization,
semantic provider call, plan preparation, approval or application is performed.
On `refs/heads/main` positive source-bound observations enter the existing
candidate queue; all other branches and detached HEAD record preview observations
only, without changing the queue or main observation cache. A preview is not
negative evidence. An absent store or failed scan must be reported separately
from a successful engineering task. The scanner remains lexical; native LSP
navigation in Planning is advisory, not automatic semantic coverage.


### Automatic learning from Harness

The host can pass a bounded task JSON file to automatic scan to retrieve relevant passive user rules by role. `memory-learn` accepts direct user quotations and reviewed observations. Explicit user rules reuse `memory-teach` storage. Technical observations require an exact source line and byte hash in the verified remote-default snapshot and enter the normal candidate approval workflow. Feature-only observations are rejected. No additional database or agent is required.
