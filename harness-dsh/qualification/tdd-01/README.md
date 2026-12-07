# Systematic TDD — qualification checkpoint

Status: **TDD-01 in progress; runtime qualification NOT completed**.
Architecture reviewed and approved (R-01 through R-10). This branch starts
at a5df8b1b737f0ba8616f8512c46f1022a95ecf35. No production behavior is
changed by the TDD-01 experiment. Do not start custom semantic rules or
declare TDD-01 accepted before real analyzer evidence and independent review.

## Execute without npm installation

Requires a .NET 10 SDK, Node, and locally available candidate NuGet packages.
The profiles in `cases.json` are exact candidate versions, not a product
dependency decision. Use an explicitly reviewed alternative manifest when
the target environment has different versions. Do not silently substitute
versions or mark unavailable packages as a coverage gap.

From harness-dsh (PowerShell):

    node --test tests/qualification/tdd01-qualification.test.mjs
    node scripts/qualify-tdd01.mjs --out (Join-Path $env:TEMP ("dsh-tdd01-" + [guid]::NewGuid().ToString("N")))

The script uses the existing NuGet package cache and a local empty feed by
default. To include a real local NuGet feed, append `--feed C:\LocalNuGet`
(repeat for multiple local feeds). To use a specific prepopulated global
package cache, append `--packages C:\LocalNuGetCache`. Both must be existing
local directories. No automatic download or npm installation. Restore uses
an explicit NuGet.Config and local source arguments. This is source
configuration, not proof of OS-level network isolation. Run on the offline
target to qualify offline availability. Use a new evidence directory for
each run; the script refuses to overwrite an existing directory.

The 25 pairs are independent compile/analyzer experiments, not runtime
proofs of business correctness. Each case compiles both defective and
corrected assertion/API variants (or intentionally invalid compiler
examples). A correct assertion can fail when deliberately fed incorrect
production data. Preserve that distinction. Review source snippets and
diagnostics together. A candidate profile may need adaptation for a
particular .NET SDK; no compatibility claims are made before execution.

Outputs: matrix.json, matrix.tsv, exact fixture source/projects, per-build
and restore logs, SARIF, binary logs, resolved assets, package license and
nuspec evidence where present, and sha256.json. Scratch projects remain in
a unique temporary directory for investigation. Inspect artifact contents
before sharing: build logs can contain local paths and environment details.
The runner is standalone qualification tooling, not a production sandbox
or a substitute for Harness process supervision. Do not run untrusted
manifests or packages.

## Matrix interpretation

- rule-detected: nominated diagnostic observed on defective fixture only.
- candidate-review: differing diagnostic exists, but mapping is not proven.
- gap: nominated rule absent or not selective, or no distinguishing
  diagnostic under the tested configuration. Not a proof that every
  available analyzer or disabled rule lacks coverage.
- control-observed: valid exact-membership comparison control; inspect
  any warning to assess false positives.
- unverified: missing/incompatible tool, package, build, evidence or
  profile canary. Must not be interpreted as absence of support.

A successful experiment is still `measured-needs-independent-review`.
A reviewer must classify partial coverage and false positives, verify
licenses and dependency compatibility, and decide whether a gap merits
a blocking rule, advisory diagnostic, or independent requirement review.
A failed profile canary invalidates its other observations. This
experiment is not itself the production semantic gate.

## Reuse assessment (source inspection; runtime probes pending)

| Component | Observed evidence | Decision / remaining qualification |
|---|---|---|
| Existing Harness RED/GREEN | src/reprolab/red-verifier.ts, green-verifier.ts, tdd.ts; exact selector inventory and frozen test/command hashes | Preserve; no duplicate gate. |
| Existing trusted runner | src/dotnet/index.ts: real TRX parsing, evaluated project inputs, native DSH shell and freshness checks | Preserve. Investigate consuming compiler diagnostics from the same build rather than adding a second build. |
| Existing DSH evidence/verification and stalegreen | package.json vendor packages, engineering.ts and README | Preserve existing receipt and freshness boundaries. |
| Existing workspace lock | src/core/workspace/workspace-lock.ts | Reuse cooperative lock; qualify crash recovery without automatically stealing it. |
| dsh-reprolab upstream | https://github.com/yuttfu/dsh-reprolab (README documents control/candidate worktrees and frozen test patches). Existing repo vendors pure verifiers under MIT. | Upstream README lists DSH 0.1.0-rc.6, unlike current 0.2.3-alpha.2. Do not install full plugin or claim compatibility yet. Need actual pinned API/source and Windows replay of uncommitted/new/deleted inputs plus evaluated MSBuild closure, cancellation and recovery. |
| dsh-red-green | https://github.com/LIghtJUNction/dsh-red-green (public listing found; repository contents not retrieved) | Unverified; no dependency or replacement authorized. Need exact source/version/API and comparative tests. |
| Roslyn MCP | Existing project policy supports explicit read-only MCP tool allowlists. Actual installed server/tool schema and project compilation provenance not accessible in this environment. | Probe actual local tools and compare compilation inputs. Tool availability alone is not trusted compiler evidence. |
| Microsoft.CodeAnalysis / SDK analyzers | SDK compiler + package candidates in cases.json | Qualify real diagnostic behavior before choosing custom analyzer or MSBuild integration. |
| FluentAssertions.Analyzers | https://github.com/fluentassertions/fluentassertions.analyzers (MIT); package 0.34.1 documented | Verify installed package and assertion-library license separately; no upgrade to v8 implicitly. |
| Stryker.NET / FsCheck | Architecture specifies optional, post-GREEN mutation and requirement-derived properties | Deferred; not required by TDD-01 or normal lifecycle. |

Existing probe can be run after the existing DSH dependencies are
available: `node --experimental-strip-types scripts/probe-upstream.mjs`.
It checks public exports and schema compatibility, not worktree replay.
Exact upstream revisions, actual installed Roslyn MCP tool definitions,
licensing and offline execution require additional native evidence.

## Implementation gate and acceptance register

| ID | State | Evidence required |
|---|---|---|
| TDD-01 / R-01, R-09 | In progress | Complete experimental matrix on real SDK and packages, analyzer canaries, rule selectivity, licensing, offline run, native upstream API comparisons and independent review. |
| TDD-02 / R-03 | Not started | Qualified analyzer gate before RED, fail-closed required evidence, optional absence not blocking, reuse of compilation. |
| TDD-03 | Not started | Existing Verification evaluates exact requirements, expected values, assertion semantics and actual RED causes, bound to complete evidence. |
| TDD-04 | Not started | Formal routing of product, test, infrastructure and insufficient-evidence outcomes. |
| TDD-05 / R-04, R-06 | Not started | Persistent complete task-scoped checkpoint, isolated replay of dirty inputs, exact dependency closure and crash/cancel tests. |
| TDD-06 / R-02, R-05, R-10 | Not started | Host-authenticated evidenceHash, expiry AND freshness, atomic persisted single-use authorization, restricted repair, re-RED/re-review, maximum two cycles, safe commit/rollback and dependent receipt invalidation. |
| TDD-07 / R-07 | Not started | Cache identity covers all compilation inputs, versions, options and references; invalidation tests and measured savings. |
| TDD-08 | Not started | Optional mutation after trusted GREEN, bounded scope/time, missing tool nonblocking. |
| TDD-09 / R-08 | Not started | Optional requirement-derived properties/oracles, independent tautology review. |
| TDD-10 | Not started (fixtures begin in TDD-01) | Multi-task .NET qualification, comparable end-to-end benchmarks, real Windows and offline acceptance, independent implementation review. |

Current execution environment: Node 22.16.0; no dotnet executable or
NuGet package cache found; network/DNS GitHub checkout and SDK metadata
download unsuccessful. Therefore the analyzer matrix has no measured
results yet. Seven isolated JavaScript tests of the checked-in qualification
logic passed (143 assertions); the Node native test runner and actual SDK
experiment have not been executed here. No claim of TDD-01 completion or
Windows compatibility.
