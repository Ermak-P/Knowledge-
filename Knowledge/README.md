# Knowledge

Project-local evidence-backed knowledge (Python 3.12).

From this directory, in a dedicated Python 3.12 virtual environment:

```sh
python -m pip install -r requirements-dev.lock
python -m pip install --no-build-isolation .
python -m unittest discover -s tests -v
```

Node.js 24 is needed for the existing OpenCode host contract tests.
The package includes storage, retrieval, source discovery, Confluence, MCP and change-request workflows.
No separate installer is needed for the Python package. The machine MCP adapter still uses the legacy installation state contract; it is not yet a standalone replacement for the former machine deployment.
Legacy installer and Python Harness integration tests are archived under `../old/`; they are not imported by the migrated tests. Full integration parity is not yet established.
