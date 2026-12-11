# Knowledge

Project-local evidence-backed knowledge (Python 3.12).

```sh
python -m pip install -e '.[mcp]'
python -m unittest discover -s tests
```

The package contains storage, retrieval, source discovery, Confluence, MCP and change-request workflows. Legacy installers, mixed integration tests and historical documents are preserved under `../old/`. The independent test subset is provisional; legacy integration coverage must be migrated before claiming full equivalence.
