> Historical design notes. Not current setup or migration instructions; see [README](../README.md) for the SQL Server-only release.

# K45–K47: consistent trust, bounded impact and maintenance input

## K45 — effective trust

Confluence proposal creation, claim lookup and status counts share the trust
policy in `knowledge.core.trust`. Exact document quotations are compared
after Python Unicode whitespace trimming on both sides. A paraphrase or a
quotation without active evidence does not establish a confirmed claim.
Implementation, historical and proposed document roles and model-reviewed
source methods remain inferred. Method names are case-sensitive.

Status uses a connection-local deterministic SQLite function for the same
quotation comparison and generates its method parameters from the shared
policy. Both legacy and revision-tracked stores use the effective status.
The original claim, evidence and sealed revision history remain unchanged;
this is a read projection, not a schema migration. Legacy active counts
remain unknown until the explicit lifecycle upgrade.

Synthetic resident read, 25,000 claims, 25,000 evidence rows and their
initial revisions (56,729,600-byte SQLite file). Half of the claims are
document claims and 6,250 have trailing whitespace in their quotations.
Seven measured requests per variant, one warm-up, alternating order:

| Metric | Baseline ba17ddc | K45 |
|---|---:|---:|
| Confirmed claims | 18,750 | 25,000 |
| Inferred claims | 6,250 | 0 |
| Median status latency (ms) | 294.98 | 316.53 |

The file was byte-identical after the reads. The corrected comparison cost
about 7.3% in this synthetic run; production latency depends on the store,
platform, evidence mix and cache state.

From the Knowledge directory, reproduce the measurement with the development
environment and optional trusted pre-fix source file:

```bash
PYTHONPATH=src python tests/benchmark_status_trust.py --baseline /path/to/old/status_summary.py
```

Omit `--baseline` to measure the current implementation alone.

## K46 — impact response budgets

The CLI and DSH read boundary limit the serialized UTF-8 JSON payload
(excluding the CLI framing newline). An unavailable graph retains its
specific `result`, `partial: true`, `absence_not_proven: true` and
`requested_path_count`. Paths are deduplicated and echoed in sorted order
up to 128 entries, stopping before the byte limit. The count is independent
of the echoed prefix. If the database is absent, only explicitly supplied
paths are counted; Git diff resolution is not attempted. The optional
fallback explanation may be shortened at a small byte budget.
Oversized error details are reduced while retaining the error code and
`details_truncated: true`. A successful graph response still uses the
existing bounded affected-symbol and evidence contract. A small or partial
response is never proof of no impact.

Tests cover 256, 512 and 2,048-byte budgets, Unicode paths, missing stores,
unavailable and stale indexes, an available graph and an oversized
project-identity diagnostic.

## K47 — maintenance input

The following maintainer commands require an explicit preview document
via `--input`: `plans-clean`, `storage-repack`, `identity-apply` and `apply`.
The maintainer permission check still precedes input loading. Missing
input returns exit code 1 and a structured JSON error, for example:

```json
{"ok":false,"error":"maintenance-input-required","details":{"argument":"--input","command":"plans-clean"}}
```

An unreadable, missing or directory input returns
`maintenance-input-unavailable`. Malformed JSON retains `invalid-json`.
A valid document still requires the exact reviewed `--approve` fingerprint;
the input loader does not authorize or perform a mutation.

Regression tests exercise the four command-line entry points, authorization
before file access, and applying reviewed previews to temporary stores.
