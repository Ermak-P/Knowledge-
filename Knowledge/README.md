# Knowledge

Project-local evidence-backed knowledge (Python 3.12). DSH is the supported agent host.

## Layout

- `src/knowledge/core/`: storage, retrieval, source discovery, Confluence, change reviews, maintenance and CLI.
- `src/knowledge/adapters/dsh/`: stdio MCP entry points for DSH.
- `src/knowledge/adapters/opencode/`: reserved namespace, no implementation or support.
- `src/knowledge/schemas/`: packaged data contracts.
- `tests/`: regression tests.

Core must not import adapters. Adapters may depend on core. No custom installer.

## Development

From this directory in a dedicated Python 3.12 virtual environment:

```sh
python -m pip install -r requirements-dev.lock
python -m pip install --no-build-isolation .
python -m unittest discover -s tests -v
```

The public commands remain `knowledge`, `knowledge-mcp`, `knowledge-maintain` and `knowledge-update-cr`.
For the read-only MCP, launch `knowledge-mcp --root <project>` using DSH's stdio MCP configuration, or invoke `python -m knowledge.adapters.dsh.mcp --root <project>` with the same Python environment.

The advanced MCP (`python -m knowledge.adapters.dsh.machine_mcp --installation <existing-state>`) still depends on the legacy installation-state contract. A fresh standalone maintainer configuration and real DSH acceptance are not yet established. Do not use the archived installer as a new dependency.

Original host commands and legacy integration tests remain in `../old/`. Full integration parity is not established.
