# Systematic TDD — implementation and qualification state

This supersedes the earlier implementation checkpoint. Architecture approval
is not native acceptance. No changes to main or the user's local IPM workspace.

| Item | Implementation | Remaining qualification or implementation |
|---|---|---|
| TDD-01 | Existing analyzer qualification runner and Windows results (WINDOWS-2026-12-01.md). | Missing analyzer packages and inconclusive cases; no invented coverage. |
| TDD-02 | SDK-only C# SemanticModel/IOperation fact collector; scoped SARIF parser; experimental prepared compilation reuses sealed test outputs in no-build RED. | Compile/run actual fact collector with installed SDK, integrate facts into production review; prove analyzer execution and complete external input provenance. |
| TDD-03 | Existing read-only Verification reviews actual requirements and scoped RED evidence. | Native DSH qualification. |
| TDD-04 | Independent diagnosis routes actual GREEN failures; uncertain/test defects block. | Native DSH qualification. |
| TDD-05 | Optional persistent source checkpoint captured before Coding. Dirty/new/deleted input replay in authored fixtures. | Complete arbitrary MSBuild closure; observed-only production checkpoints deliberately cannot replay. |
| TDD-06 | Single-use proof reservation, persistent journal, restart detection across run IDs, staged analyze/RED/review/GREEN/prepare protocol in native fixture suite. | Native restricted Testing activation, transactional publication and dependent receipt invalidation in live workspaces. |
| TDD-07 | Bounded cache policy, binary seal and reuse within RED. | Evaluated compiler/SDK/package/reference/import identities before cross-run semantic cache reuse. |
| TDD-08 | Optional mutation eligibility policy. | Actual Stryker integration; local tool not found in supplied Windows inventory. |
| TDD-09 | Requirement-derived deterministic property checks in calculator and JSON fixtures. | Optional FsCheck integration; local package not found in supplied Windows inventory. |
| TDD-10 | Five native .NET scenarios with real process execution, TRX, checkpoints, prepared compilation, proof validation, replay and timing. | Execute native suite; compare measured results with baseline; independent review and Windows acceptance. |

## Opt-in configuration

- `experimentalSemanticCompilation: true`: pre-RED compilation with existing
  compiler/analyzers, exact source and prepared output identity checked before
  and after no-build execution. Default remains disabled pending qualification.
  This is not a full external-input seal or proof every analyzer executed.
- `experimentalCheckpointDirectory`: explicitly selected existing absolute
  directory outside the managed workspace. Per-workspace checkpoints contain
  source contents; protect the storage. `checkpointLimits` bounds capture.
  Observed source inventories never confer replay eligibility. An unresolved
  repair journal blocks a new run instead of assuming rollback.
- Neither switch enables live writes to frozen tests.

## Upstream reuse

Reviewed actual sources of dsh-reprolab at
[bdf332e](https://github.com/yuttfu/dsh-reprolab/tree/bdf332e37b19fbe50e2377ad8911e6d600d44d30):
`src/git/baseline.ts` (`freezeDirtyBaseline`) handles tracked differences and
explicit untracked inputs; `src/git/workspace-manager.ts` forbids overlapping
test/fix changes with the frozen dirty baseline. The latter is not directly
compatible with replaying changes to an already-dirty scaffold/test tree.
Existing vendored pure RED/GREEN verifiers remain reused. The upstream DSH
dependency versions differ; native runtime compatibility is unverified.
The dsh-red-green adapter remains unqualified.

## Tests

From harness-dsh on a checkout with the installed dependencies and .NET 10 SDK:

    npm run test:systematic-tdd
    npm run test:systematic-native

The native suite uses the existing checked-in offline test feed and disposable
synthetic projects. It does not publish to the user's workspace or require
Stryker/FsCheck. The deterministic oracle is authored with each fixture and
does not pretend to be an independent LLM judgment of arbitrary code.

Executed here on actual Node v22.16.0: four semantic/output tests (4 passed)
with real filesystem reads and writes. SARIF parser inputs in these tests
are synthetic; this does not prove that the SDK analyzer runs. Earlier
implementation checkpoint: 9 policy tests / 92 assertions and 56 lifecycle
scenarios with injected test doubles, not an actual DSH execution.
New checkpoint tests, actual compiler fact collector, and native five-task
suite not executed in this environment. No SDK or installed DSH native
dependencies available, and checkout DNS failure. No measured speedup claim.

## Acceptance

Do not mark TDD-01 through TDD-10 complete or merge based on these results.
The remaining implementation work, not merely testing, is identified in the
table. In particular automatic publication of repaired frozen tests is not
enabled. No new required package dependencies.
