> Historical design notes. Not current setup or migration instructions; see [README](../README.md) for the SQL Server-only release.

# Structural refactoring — 2026-12-27

Baseline: `cd45dc0b11fb36db82df18d8f8ba17c0ab8d484d`.
The goal is to make the current Knowledge implementation easier to read,
review and change without changing the product contract. This is not a
storage-format upgrade, a new knowledge source or a change to the DSH workflow.

## Ownership and dependencies

| Responsibility | Owning implementation |
| --- | --- |
| SQLite connection, transaction, publication/access boundary | `core/store.py` |
| Record shapes, schema and graph validation | `core/record_schema.py` (does not need Store) |
| Candidate admission and Git batch receipts | `core/candidate_admission.py` |
| Queue/plan/revision/receipt cross-checks | `core/store_control.py` |
| Plan preparation, approval, application, acknowledgment | `core/store_plans.py` |
| Exact statement groups and copy-on-write reconciliation | `core/plan_deduplication.py` |
| Context retrieval, exclusions, dependency closure and byte budget | Named stages in `core/context_delivery.py` |
| Scan resume compatibility and gap recovery | `core/discovery_resume.py`; execution stays in `ScanSession` |
| Source schema recognition, streaming row validation and migration digests | Named stages in `core/identity_migration.py` |
| Compiler output validation | `core/semantic_contract.py`; graph I/O stays in `semantic_index.py` |
| Impact, reviewed requirement paths and NUnit observations | Named stages in `core/engineering_analysis.py` |
| Confluence claim/evidence proposals | `core/confluence_proposals.py`; synchronization and durable workflow state remain separate |
| Confluence discovery pages and follow-up work | Named handlers in `core/confluence_command.py` |
| CLI routing and permission check | `core/cli.py` |
| DSH lifecycle registration | `dsh/index.js` |
| Context maintenance flights, mailbox and caches | `dsh/context-service.js` |
| Prompt formatting | `dsh/context-prompt.js` |
| DSH command implementations | `dsh/project-commands.js` |

Store retains its existing interfaces and transaction ownership. Extracted
handlers receive the owned store/connection instead of constructing a second
store. Existing fault-injection hooks, access checks, error codes, plan
fingerprints, receipts, budgets, source/branch identity and durable schemas
are preserved. No new external dependency or global service is introduced.

## Repeatable measurements

Run `python tests/complexity_audit.py` from the Knowledge directory. The score
counts explicit branches, loops, comprehensions, try/except and Boolean
operators in the function AST; this is a structural proxy, not formal
cyclomatic complexity, latency or a correctness guarantee.

| Metric | Baseline | Refactored |
| --- | ---: | ---: |
| Store class, lines | 947 | 422 |
| ScanSession class, lines | 348 | 241 |
| DSH index.js, lines | 696 | 258 |
| Python functions with branch score > 50 | 27 | 18 |
| Highest function score | 222 | 70 |
| Direct top-level core import cycles | 0 | 0 |
| Python source lines | 18,218 | 18,963 |
| DSH source lines | 1,913 | 1,955 |

More physical lines are intentional: explicit stage boundaries, names and
less compressed implementation improve readability. The underlying domain
rules are not removed. In particular, splitting modules does not make the
whole dependency graph acyclic when lazy imports are included. The audit
reports both kinds of imports, and the architecture test prevents direct
top-level cycles and selected reverse dependencies to the Store facade.

## Verification

- Full Python discovery: 378 tests, 375 passed and 3 Roslyn tests skipped
  because the .NET analyzer was not built in the execution environment.
- Final targeted checks after the additional scan, migration and Confluence
  workflow extractions: 50 + 36 + 44 tests passed (these overlap the full suite).
- DSH: 43 tests passed.
- Load checks: 8 passed, including streaming migration above 128 MiB.
- Independent existing audit: 16 passed; mutation suite: 6/6 safety mutants killed.
- New contract tests preserve 64 deterministic reconciliation combinations
  including diagnostic output and progress events, verify caller records are
  not mutated, enforce CLI write permissions and protect the eager import graph.
- `python tests/compare_context_contract.py /path/to/baseline/Knowledge/src`
  compared 128 context responses (working/primary, budgets, query and status
  settings) and an import preview plus progress events on the same synthetic
  SQLite store: exact equality with baseline.

Windows and compilation of the actual Roslyn analyzer require CI; no claim is
made that they were run locally. Local checks do not replace a real project
benchmark or prove correctness for all future inputs.

## Remaining complexity

The next most complicated functions are auto-init orchestration, Git source
inventory, engineering gap analysis and the CR workflow. They implement
substantial state and authority boundaries rather than a single pure algorithm.
They were inventoried but not rewritten merely to lower the score. Future work
should isolate their transitions with dedicated replay fixtures. The existing
ContextEngine ranking and the C# analyzer were left intact to avoid unnecessary
changes to ranking and compiler integration. No database contents or user
project configuration have been modified.
