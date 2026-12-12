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

Run the separate load suite explicitly: `python -m unittest discover -s tests -p "load_*.py" -v`. This includes the 1,000-page inventory and large snapshot cache tests; ordinary CI retains the small pagination and corruption cases.

The public commands remain `knowledge`, `knowledge-mcp`, `knowledge-maintain` and `knowledge-update-cr`.
For the read-only MCP, launch `knowledge-mcp --root <project>` using DSH's stdio MCP configuration, or invoke `python -m knowledge.adapters.dsh.mcp --root <project>` with the same Python environment.

For maintenance, explicitly select a separate existing state directory (outside the project):

```sh
knowledge-mcp --root /path/to/project --mode maintainer --state-dir /path/to/knowledge-state
```

Readonly is the default. The project root and mode cannot be changed by MCP requests. The state directory stores durable scan and plan jobs. It needs no installer manifest or release pointer. To use semantic candidate submission, create `config/provider.json` in the state directory with `{"provider":{"endpoint":"http://127.0.0.1:9931/v1/chat/completions","model":"local-model","evidence":"live"}}` (replace endpoint/model with the actual provider). Lexical scans and ordinary plans do not require a provider. Existing installer state is deliberately refused; preserve it separately and do not copy its old approval receipts into the new state directory. Real DSH acceptance remains pending.

Original host commands and legacy integration tests remain in `../old/`. Full integration parity is not established.

## Maintenance boundary

Knowledge backups, restores and identity migration operate only on `.knowledge/`. They never migrate or archive `.harness/`. Legacy combined backups and unfinished combined maintenance/identity transactions require the original archived runtime; finish them before upgrading. Old Harness journal index commands are no longer supported.

Legacy automatic capture and external Harness candidate queues are not supported. Before migrating an old `.ai` store, use the archived runtime to convert any external queue losslessly into `.ai/state/candidates.json`. Historical receipts already stored in Knowledge remain valid; no new capture receipts are generated.

## Current feature boundary

Use the DSH MCP for durable scanning, diagnostics, candidate submission, plan preparation/application, Confluence and change review. The operator CLI retains `scan` for synchronous maintenance/debugging, but the old `knowledge-init`, `knowledge-candidates-update`, `knowledge-candidates-push` aliases and standalone `project_commands` / `auto_init` command-line entry points are removed. Runtime source and schema identity is cached while the file inventory and file metadata are unchanged; restart the MCP after changing installed code.

Operational memory is passive: explicit `memory-teach`, lookup, inspection, history and retirement remain available. No Docker/Kafka probes, automatic message ingestion, new execution bindings or recovery grants are provided. Existing instruction history and stored receipts are preserved; historic procedure bindings are not exposed as executable instructions through MCP. Complete pending legacy executable instruction transfers with the archived runtime before upgrading. Historical transfers are inspected and validated only; no transfer can be created or resumed through current interfaces.

SQLite record validation checks the pinned package schemas and the record graph directly in memory. The `.ai` migration still verifies its source layout and schema compatibility. Context delivery supports the compact representation only. Both V1 and V2 verify the same pinned schema set and use a shared graph validator, preserving historical-edge rules. Execution telemetry remains historical data, not a reconstructed instruction state.

The maintenance modules are intentionally retained: `confluence_command.py` owns scoped, resumable collection work exposed by MCP; `plan_storage.py` owns approved plan retention and receipt protection; `runtime_migration.py` resolves the offline legacy-layout fence without overwriting user data. These are not obsolete installer routes.
