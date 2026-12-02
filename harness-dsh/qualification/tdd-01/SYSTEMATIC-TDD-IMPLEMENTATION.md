# Systematic TDD — implementation and qualification state

Updated 2026-12-02. The earlier successful Windows qualification applies to
the previous implementation (through 317c947cfbe96e7c5f97c62d1cc866afca5fce80),
not to the new integrations. No changes to main or the user's IPM workspace.

| Item | Implementation | Remaining gate |
|---|---|---|
| TDD-01 | Actual analyzer matrix: 11 detections, 11 gaps, 1 control, 2 unverified MSTest cases; NUnit and FluentAssertions primary. | Independent review of gaps; optional MSTest deferred. |
| TDD-02 | SDK-only SemanticModel/IOperation facts and scoped SARIF validation; opt-in compiler hook supplies real facts to Independent Test Review without modifying project files. | Windows qualification of the new hook and exact compilation inputs. |
| TDD-03 | Independent read-only Verification reviews actual RED evidence and scoped compiler facts when enabled. | New compiler-fact review integration qualification. |
| TDD-04 | Independent diagnosis routes production defects to Coding, uncertain and test defects block until repair adapter is qualified. | Production staged Testing adapter. |
| TDD-05 | Persistent checkpoint store, native five-scenario replay, experimental SDK ProjectGraph evaluation with transitive projects, imports and hashed observed files via an explicitly configured SDK-compiled task assembly. | Complete actual build/runtime dependency closure; graph observation alone cannot authorize replay. |
| TDD-06 | Single-use proof reservation, persistent journal, staged analyze/RED/review/GREEN; single-file publication host guard, original backup, Windows File.Replace implementation, pre-replacement receipt invalidation, post-replacement GREEN, disposable native publication fixture. | Qualify actual Windows replacement and crash boundaries; integrate restricted Testing activation and publication in the live lifecycle. Multi-file atomic repair is not supported. |
| TDD-07 | Bounded cache policy and same-run prepared output reuse; review key includes semantic facts. | Full compiler/SDK/package/reference provenance before cross-run reuse. |
| TDD-08 | Optional installed Stryker executable canary after trusted GREEN, limited to one source in a disposable fixture; report is advisory. | Actual local Stryker run and qualified production integration. |
| TDD-09 | Deterministic properties and optional exact-version FsCheck.NUnit properties with known negative mutants in disposable fixtures. | Actual local FsCheck execution and qualified production integration. |
| TDD-10 | Five native scenarios; earlier Windows xUnit replay 5/5, systematic native 7/7, regression 336/336, acceptance 1/1, DSH 23 passed / 1 skipped (Knowledge MCP). New NUnit and publication scenarios added. | Execute new Windows integrations, compare comparable timings, independent implementation review. |

## Configuration

- `experimentalSemanticCompilation: true` enables prepared compilation.
- `semanticFactsAnalyzer`: absolute path to trusted external
  Harness.SemanticFacts.dll built against the same installed SDK. Use only
  with prepared compilation and projects without an alternate custom
  CustomAfterMicrosoftCommonTargets hook. No project-file modifications;
  the compiler hook is experimental and not a universal MSBuild import
  replacement.
- `experimentalEvaluatedGraph: true`: experimental evaluation via actual
  SDK ProjectGraph. Requires `nativeTaskAssembly` pointing to a trusted absolute external `Harness.NativeTasks.dll` built from `tools/native-tasks/NativeTasks.csproj` against the same SDK. Records observed imports, projects and file hashes, not
  all resolved references or arbitrary custom target side effects. The
  resulting checkpoint remains explicitly replay-ineligible.
- `experimentalCheckpointDirectory`: existing absolute directory outside
  workspace. Contains source bytes, so protect it. Capture remains bounded.
- None of these settings grants live frozen-test write permission.

## Verification

The source snapshot plus changed runtime modules and five new regression
tests were exercised on Node 22.16.0 (below supported production engine).
Offline npm test: 341 tests, 335 passed, 0 failed, 6 platform skips.
The five additional tests check semantic scope/framework, graph file hashes
and transitive nodes, and publication guards using an injected replacement
callback on real files. This is not a native Windows replacement test.
The final journal-completion ordering fix was included in that local run.
No .NET SDK here; the new native suite is not executed here.

For a targeted run from harness-dsh on Windows with installed dependencies
and the user's local packages, use PowerShell:

```powershell
$env:DSH_SYSTEMATIC_FRAMEWORK = "nunit"
$env:DSH_SYSTEMATIC_PUBLISH = "1"
npm run test:systematic-native
```

NUnit fixture uses exact NUnit 5.0.0 / NUnit.Analyzers 4.15.0 /
NUnit3TestAdapter 6.3.1 / Microsoft.NET.Test.Sdk 17.14.1, existing local
package cache plus checked-in offline feed, a generated lockfile and
transitive archive hashes. Set DSH_NUNIT_PACKAGE_CACHE if the global cache
is in a non-default location. Optional DSH_FSCHECK_NUNIT_VERSION and
DSH_STRYKER_EXE require actual locally installed packages/tool; no automatic
installation. Publication changes only disposable synthetic workspace
files. A failed uncertain publication retains evidence and must not
automatically overwrite or restore user data. Do not share raw source or
secrets from diagnostics.

## Acceptance boundary

Architecture review and earlier Windows tests do not approve these new
changes. Automatic live repair/publication remains disabled. A safe
production adapter, complete provenance, and the remaining qualification
and independent review gates are required before merge. There is no
measured speedup claim and no new mandatory npm or NuGet dependency.

## 2026-12-02 Windows NUnit qualification and corrective round

Input `DSH-Retest-20261202-110217.zip`: 341/341 regression tests passed; native suite 0/7. The latter count includes the parent and five replay scenarios and the graph/semantic canary. All 74 diagnostic hashes verified. Four NUnit scenarios reached the publication adapter after successful replay and GREEN; Windows rejected the PowerShell script with AuthorizationManager. The async fixture failed compiler analysis with NUnit2059. The semantic hook passed its assertions; the subsequent inline MSBuild graph task failed CS0012 (System.Runtime 10.0.0.0). No confirmed publication. Four disposable workspaces were deliberately retained for investigation; their retention alone does not prove a live child process.

Corrective changes: build graph and publication tasks against the actual installed SDK as a regular net10.0 project with SDK references (no package downloads); replace inline compilation and standalone PowerShell script with typed compiled MSBuild tasks. This does not change PowerShell execution policy or OS access controls. Await both NUnit async assertions. Stop additional replay scenarios after uncertain publication or process cleanup; distinguish the two diagnostics. Add one regression for graph task DLL scope and property separators. Local reconstructed runtime sources: 336 passed, 6 platform skips, 0 failed (342 total); focused graph/Windows-command tests 16/16 passed. No .NET SDK in local environment; actual compiled task build, Windows replacement and async NUnit rerun are pending. Existing automatic live repair remains disabled.

Run semantic-facts-native and systematic-native separately. Only proceed to the second if the first succeeds. No live IPM test, policy changes, or additional dependency installation.
