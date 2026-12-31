> Historical design notes. Not current setup or migration instructions; see [README](../README.md) for the SQL Server-only release.

# Engineering knowledge · K17–K21

The later [K22–K28 operations](ENGINEERING-K22-K28.md) extend this layer with temporary worktree knowledge, evaluation, vocabulary, architecture maps, monitoring observations and gap inventory.

The existing lexical Discovery and canonical claims remain authoritative for
their own evidence. The engineering graph is an optional, rebuildable SQLite
index. The four new native DSH / readonly MCP tools are
`knowledge_impact`, `knowledge_tests`, `knowledge_traceability` and
`knowledge_decisions`. They do not execute tests, builds, or edits. Use the tool
catalog for exact argument and response schemas.

## K17 — evaluated semantic snapshots

Install and configure the trusted analyzer as described in
[SEMANTIC-INDEX.md](SEMANTIC-INDEX.md). Use the actual solution path and SDK:

```text
/knowledge-semantic-index {"solution":"Product.sln","configuration":"Debug","target":"net10.0"}
/knowledge-semantic-index {"solution":"Product.sln","configuration":"Debug","target":"net10.0","scope":"working"}
/knowledge-semantic-index {"solution":"Product.sln","configuration":"Debug","target":"net10.0","evaluated":true}
```

The default mode still reads committed Git blobs without evaluating project
MSBuild imports. The **explicit** evaluated mode uses the local SDK's MSBuild
property/item evaluation, including evaluated Compile, ProjectReference,
PackageReference, FrameworkReference, global Using and compiler settings.
It uses already-restored local NuGet compile assemblies from
`obj/project.assets.json` and hashes actual metadata reference bytes.
It does not run restore, build targets, analyzers or generators. Only use
evaluated mode with a **trusted project and trusted MSBuild imports**:
property functions and SDK resolution may execute during evaluation. This
mode requires a clean checkout at the exact selected commit. Restore
dependencies separately using your usual trusted workflow. Missing assets,
unsupported inputs, generated source, custom references, analyzer/generator
dependencies and other coverage gaps are reported, not silently treated as
successful full-project coverage. Supported selections are Debug/Release and
net8.0/net9.0/net10.0; limits include 256 projects, 12,000 source files and
64 MiB source input.

Primary and working graphs are independently keyed by revision, solution,
configuration and target. Working means the committed local HEAD, not
uncommitted source. A dirty live worktree can still be navigated via the
existing native DSH Serena/Roslyn MCP providers; these are advisory evidence.
Pass `compare_providers: true` to native `knowledge_symbols` to compare
matching names and locations explicitly. Provider agreement is not compiler
or runtime proof. The index never changes checkout or creates a Git worktree.

Incremental reuse is by connected project-reference component, including
source bytes, compiler/analyzer identity, model, restore and reference-pack
fingerprints. Changes recompile that component; disconnected unchanged
components can be reused. A fully connected large solution may therefore
recompile as a unit. The per-user authenticated cache is disposable; a missing
or invalid cache falls back to fresh analysis. Graph reads verify the graph
seal and source scope; exact root lookups use indexed SQLite keys. Coverage,
cache reuse and gaps are observable in the semantic-index response.

## K18 — change impact

`knowledge_impact` takes an exact symbol/name/signature, repository-relative
`source_paths`, or exact Git `base` and `head` commits. Select a scope
and result depth/budget. For example, from PowerShell:

```powershell
knowledge impact --root C:\Git\UMUH --task Calculate --solution Product.sln --depth 4
knowledge impact --root C:\Git\UMUH --source-paths src/Core/Calculator.cs --depth 3
```

Results distinguish direct and indirect static consumers, project references,
public/protected declarations, candidate NUnit tests, reviewed current
business rules and decisions. A diff identifies unmapped paths and the
indexed side. A deleted symbol may require the base graph; a query does not
automatically build either side. The report is conservative and bounded,
not an assertion of complete impact. Reflection, external consumers,
runtime configuration, dynamic dispatch and missing graph inputs remain
unknown. Missing results do not prove safety of a change.

## K19 — NUnit knowledge

The compiler graph recognizes NUnit attributes from the referenced
`nunit.framework` assembly, fixture relationships and static dependencies.
`knowledge_tests` can query a test name or production symbol. Static
dependency and setup paths are candidate tests, **not execution coverage**.
Reverse impact follows the compiler's declaration and inheritance edges from
NUnit lifecycle methods to the declaring fixture and derived fixtures. This
also identifies tests whose only dependency is in setup or teardown. Depth
and traversal limits still produce a partial result.

Run the existing NUnit workflow separately, using its NUnit3 XML output
(e.g. NUnit Console's `--result=TestResult.xml;format=nunit3`). No VSTest
dependency is introduced. Import the original artifact, with its exact
solution, configuration, target and committed source revision:

```powershell
knowledge test-results --root C:\Git\UMUH --input C:\Temp\TestResult.xml --head $commit --solution Product.sln --configuration Debug --target net10.0
knowledge test-knowledge --root C:\Git\UMUH --task Calculate --solution Product.sln
```

Or invoke the explicit DSH command:
```text
/knowledge-test-results {"path":"C:/Temp/TestResult.xml","revision":"<exact Git SHA>","solution":"Product.sln","configuration":"Debug","target":"net10.0"}
```

The run is immutable and duplicate imports are idempotent. Exact method
name mapping is accepted only when unique in the selected graph. Ambiguous
and unmapped cases remain observations, not guessed relationships.
Mixed passed/failed outcomes for the same case in the same revision and
scope are a potential flaky signal, not proof. XML input is bounded and
DTD/entity declarations are rejected. Only test identity, outcome and
duration are retained, not arbitrary failure output. The artifact and scope
are supplied by the operator: the system does not independently witness the
run or import actual line/branch coverage.

## K20 — reviewed trace links

Claims backed by registered Confluence snapshots can be inspected with
`knowledge_traceability`, including missing reviewed implementation/test
links, stale proof and explicitly reviewed discrepancies. No link is
automatically asserted by model similarity. Review each correspondence
before adding it. Example CLI JSON file (the endpoint IDs must come from
actual Knowledge output):

```json
{
  "action": "trace",
  "id": "checkout-implementation",
  "expected_revision": 0,
  "data": {
    "from": {
      "kind": "symbol",
      "id": "<actual sym.* ID>",
      "revision": "<exact Git SHA>",
      "solution": "Product.sln",
      "configuration": "Debug",
      "target": "net10.0"
    },
    "to": {"kind":"claim","id":"<actual claim ID>","revision":1},
    "relation": "implements",
    "reason": "Reviewed source against registered shipping requirement",
    "status": "active"
  }
}
```

`knowledge engineering-manage --root PROJECT --input LINK.json`, or DSH
`/knowledge-trace-link` with that JSON object minus the `action` field.
Available relations: `implements`, `verified_by`, `documented_by`,
`supersedes`, `constrained_by`, `contradicts`. Endpoints:

- `claim` / `decision`: kind, id, revision (positive integer).
- `confluence`: kind, identity, revision, snapshot from registered
  source binding, plus an exact quote from registered text.
- `symbol` / `test`: kind, id, exact Git revision, solution, configuration,
  target. Test must have a bound NUnit attribute.
- `source`: kind, path, exact Git revision, content_hash (sha256:…),
  one-based line, exact trimmed line quote. This also covers SQL/config.
- `test_result`: kind, run and case (actual artifact-derived IDs).

A current symbol requires verified graph and Git evidence. A current
Confluence link must match the registered latest snapshot. A current
test result must match the current revision; a direct test-to-result link
also checks the selected build scope and method name. Requirement coverage
is calculated from all latest active links independently of display filters,
history and pagination. A retired link is never current. The coverage output
includes `compatible_build_coverage` (implementation and test links share a
solution, configuration and target, or the implementation has exact unscoped
Git evidence) and `test_execution_review_links` (current reviewed links to
non-passing execution observations). Non-passing observations require review
even when another passing observation exists. Retire a superseded reviewed
link explicitly. These links support traceability, not automatic conclusions
about behavior. Inspect older
revisions via `knowledge traceability --root PROJECT --task ID --include-history`.
Historical Confluence snapshots referenced by records are retained during GC.
A source or document change can require re-review. A missing link is not
proof that implementation or tests do not exist.

## K21 — architecture decisions

Example operator-confirmed project decision (change wording and scope to the
actual project):

```json
{
  "action": "decision",
  "id": "nunit-over-vstest",
  "expected_revision": 0,
  "data": {
    "decision": "Use NUnit for project tests",
    "reason": "Confirmed project test framework standard",
    "scope": ["testing", "NUnit", "tests"],
    "constraints": ["Do not use VSTest"],
    "alternatives": ["VSTest rejected"],
    "source": {"kind":"user","reference":"Explicit maintainer decision"},
    "status": "active",
    "review_when": "When the maintainer changes the test framework",
    "review_due": null,
    "superseded_by": null
  }
}
```

`knowledge engineering-manage --root PROJECT --input DECISION.json`, or DSH
`/knowledge-decision` with the JSON minus `action`. A decision can also
cite a current claim, registered Confluence quote or verified source line.
Use `expected_revision: 0` for creation and the last returned revision
number for updates; conflicts are rejected. States: proposed, active,
retired, superseded. Supersession requires an existing active successor.
Query with `knowledge_decisions` or
`knowledge decisions --root PROJECT --task NUnit --include-history`.
Review dates and triggers are visible, not autonomous approvals.
Only relevant, user-attested active decisions are included in bounded
existing session rules; explicitly use scope `project-wide` for a general
rule. Nothing is pre-seeded into individual repositories.

## Storage and upgrade

The engineering records use versioned, checksummed metadata in the canonical
project SQLite, protected by existing identity and maintainer controls.
No new independent authoritative database or migration of existing claim IDs.
Status, validation and export include the new records; identity migration
archives existing engineering records rather than silently promoting them to
a different project. Bounded storage: 5,000 immutable engineering revisions
and 64 MiB. Retire/revise, do not edit SQLite payloads manually. Existing
`/knowledge-init` and `/knowledge-update` remain the usual lexical maintenance
workflow; semantic analysis and engineering writes are explicitly requested.

## Scoped NUnit execution review (K34–K35)

`knowledge_traceability` and `knowledge_gaps` share one coverage calculation.
A requirement can have a reviewed implementation and static test link without
an observed successful execution. A current, exact `verified_by` link from the
requirement to a test and from that **same versioned test** to a result carries
the run ID, parameterized case, build scope and outcome into requirement
coverage. Test-to-test cycles and unrelated graph paths do not transfer results.
`static_test_links_without_mapped_execution`, `test_execution_observations`,
`test_execution_review_links` and `successful_execution_observed` distinguish
these states. Failed, Skipped, Inconclusive, stale and ambiguous observations
require review; passing reported XML is not independently verified execution.

Only an explicitly later, timezone-aware NUnit `end-time` (or `start-time` when
`end-time` is absent) for the same exact bound method, case name, commit,
solution, configuration and TFM supersedes an older dated observation. The
older run remains in the report with `superseded` and `superseded_by`. Without
reliable order, opposing results remain visible; import order is not run order.
Distinct parameter sets are never allowed to erase each other's outcomes.
If a run reports distinct cases with the same custom full name, no case in
that group can supersede an earlier observation by timestamp alone.
Direct requirement-to-result links remain reviewed observations, not exact
method identity. They cannot silently supersede other runs.

`knowledge_impact` filters every reviewed edge by solution, configuration and
TFM, retaining source-line links that have no compilation scope. XML method
names are matched against test methods in the selected compiler graph. A name
that matches overloads or multiple projects is ambiguous even if the XML case
contains argument text. No signature is guessed from displayed arguments.
For an explicit operator choice on a test-to-result `verified_by` trace, add:

```json
{"test_mapping":{"author":"reviewer-id","reason":"Reviewed the exact method and source assembly for this run"}}
```

This is an optional field inside the trace data, with exact endpoints and the
usual reviewed `reason` and `status`. It is stored as part of the immutable
engineering revision. The link can report `current=true` with
`test_mapping.kind=operator-reviewed` and `unique=false`; this is not a unique
static mapping or independently proven execution, so it remains a review gap.
Existing ambiguous links without this review remain in history, but are no
longer treated as current until explicitly re-reviewed. `knowledge_tests`
reports the same ambiguous name and any operator choices.
