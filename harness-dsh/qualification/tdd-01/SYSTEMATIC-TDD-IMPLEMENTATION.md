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
  with prepared compilation and evaluated graph inspection. The host rejects
  projects with an alternate CustomAfterMicrosoftCommonTargets hook before
  issuing semantic evidence. The instrumentation writes to private scratch.
- `experimentalEvaluatedGraph: true`: experimental evaluation via actual
  SDK ProjectGraph. Requires `nativeTaskAssembly` pointing to a trusted absolute external `Harness.NativeTasks.dll` built from `tools/native-tasks/NativeTasks.csproj` against the same SDK. Records observed imports, projects and file hashes, not
  all resolved references or arbitrary custom target side effects. The
  resulting checkpoint remains explicitly replay-ineligible.
- `experimentalCompilerProvenance: true` collects actual Csc task inputs at
  RED and GREEN using the SDK helper and ProjectGraph. The checkpoint binds
  the RED observation. Prepared execution rechecks the input seal and the
  host compares observed dependencies, compiler settings, and selected
  MSBuild environment bindings. See the
  [current qualification](../final/README.md) for the evidence boundary and
  Windows rerun.
- `experimentalCheckpointDirectory`: existing absolute directory outside
  workspace. Contains source bytes, so protect it. Capture remains bounded.
- None of these settings grants live frozen-test write permission.

## Verification

The history below records earlier revisions. The
[historical qualification and review](https://github.com/Ermak-P/Knowledge-/blob/4f5978e2b2ed00435872c222c222a713f8f3d17b/harness-dsh/qualification/final/REVIEW.md) identifies the new
candidate, measurements and remaining release gates.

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

The NUnit fixture prefers NUnit 5.0.0, NUnit.Analyzers 4.15.0,
NUnit3TestAdapter 6.3.1, and Microsoft.NET.Test.Sdk 17.14.1. For a missing
preferred package it selects the newest stable version in the local cache,
records the selected versions, generates a fixture lockfile, and hashes
the exact transitive archives. Set DSH_NUNIT_PACKAGE_CACHE if the global cache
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

## 2026-12-02 successful Windows native retest

Archive DSH-Retest-20261202-113036.zip: CRC valid, 32 check manifests,
118/118 artifact hashes and byte counts verified, 27 actual TRX reports.
15 reports have expected failed tests, 12 passing; aggregate 41 passed
and 15 failed test rows across all intermediate and final runs.
These failures are intentional RED and defective-test GREEN checks.

- Semantic/graph canary 1/1, 9.16 s total; SDK 10.0.400, Roslyn 5.9.0.0,
  seven bound invocations, two graph projects, 132 observed inputs,
  7,112,656 bytes. SDK-compiled native task succeeds.
- NUnit systematic native 6/6, 254.39 s total (five child scenarios
  plus parent). All five completed the fixture publication, including
  actual File.Replace, dependent EvidenceBook invalidation and
  post-publication live GREEN according to the native test assertions.
- Calculator 53.21 s; parser 49.42 s; JSON 52.84 s; async 48.08 s;
  multi-class 48.23 s. Repeated RED 3.234–3.396 s;
  repeated GREEN 5.945–6.117 s. No comparable end-to-end speedup claim.
- No PowerShell policy change required. No real IPM modification.
- No separate execution of optional Stryker or FsCheck demonstrated.
- Full regression 341/341 refers to the previous supplied Windows round,
  not this archive.

After reviewing the successful run, tightened the repair authority:
DefectProof is recursively frozen and registered in a process-local
WeakMap when minted. The store and orchestrator require that original
host-issued instance, not a JSON copy or a substituted justification.
Persistence is audit evidence, not transferable write authority.
The four modified source/test files were reconstructed against the
supplied source archive, verified with matching Git blob hashes after
commit, and exercised in actual Node 22.16.0: 16/16 focused policy/store
tests passed, no skips. This change has not been included in a Windows
native rerun. No new external dependencies.

The fixture results validate the restricted single-file publication
primitive, not an arbitrary live MSBuild closure, native staged Testing
activation or production lifecycle publication. Observed checkpoints
remain replay-ineligible, cross-run semantic cache reuse remains
unqualified, and main is unchanged. Independent implementation review
still required before acceptance.


## Production lifecycle integration: restricted repair proposal and observed input guard

Implemented after the successful Windows fixture qualification. The previous
7/7 Windows result does not establish qualification of these new changes.

- The production lifecycle now routes a verified `test-defect` diagnosis to
  an opt-in Testing activation, instead of retrying Coding. Set
  `experimentalFrozenTestProposal: true` together with an absolute external
  `experimentalCheckpointDirectory`. The mode is disabled by default.
- The host supplies bounded immutable RED/current GREEN source snapshots and
  the independent diagnosis. Exactly one existing cited assigned C# test
  source is eligible. The model returns a complete proposed replacement via
  `structured_output`. Native registry masking exposes exactly that tool;
  the runtime guard denies every other tool. An unexpected scope-local
  tool blocks activation. Testing cannot write live frozen tests, even if
  another activation mode was requested.
- The host validates freshness, distinct verifier/proposer identity, scope,
  original test hash, bounded UTF-8 source and candidate bytes. The
  checkpoint store persists `proposals/<id>/candidate.cs` and
  `manifest.json` outside the working tree, without overwriting an existing
  proposal for the same run/task/failure. These are unverified audit
  artifacts, not a DefectProof or acceptance receipts. The result is
  explicitly blocked, with the proposal location in diagnostics. No live
  repair/publish permission is granted and no production mutation occurs.
- Rehash positively observed MSBuild inputs and helper/analyzer binaries
  before and after prepared compilation reuse and checkpoint capture.
  Byte changes invalidate the evidence even when size/mtime are preserved.
  Reject conflicts, aliases, unsupported file types and exceeded budgets.
  This is NOT a complete compilation closure; observation stays
  replay-ineligible. Cross-run semantic cache stays unqualified.
- Add EvidenceBook.invalidateAfterTestRepair: drain and invalidate
  deterministic and semantic evidence for ALL run tasks before publication,
  conservatively including already-accepted tasks. The fixture publisher
  invokes this method. Production publication remains disabled.

### Verification in this environment

Used the uploaded source archive with reconstructed updated runtime files,
checked changed source hashes against repository blobs. Actual Node
22.16.0 (below supported production Node range), offline installed vendor
dependencies. No installed .NET SDK or Windows sandbox here.

- Focused runtime/policy/repair/input/host tests: 147 passed, 6 platform
  skips, zero failures (153 total).
- Regression command from the uploaded archive plus the new proposal and
  observed-input tests, updated runtime and immutable-proof test:
  338 passed, 6 platform skips, zero failures (344 total).
  This is a reconstructed regression, not the complete latest branch
  test set; it does not include the six later systematic-integration
  cases. The focused run is a subset, not an additional 147 tests.
- Actual DSH scope/tool registry test: 1/1 passed. It confirms the
  structured-output-only mask, other scope preservation and fail-closed
  handling of an unexpected local write tool. It does not prove process
  isolation or a complete native repair activation.
- New Windows native end-to-end results remain pending.

### Outstanding acceptance gates

1. Complete resolved compilation/build/runtime input closure for real
   projects, including arbitrary imports/targets, compiler references,
   toolchain and external inputs. A ProjectGraph observation does not
   establish this closure.
2. Native staged process isolation independent of the live workspace.
   Existing session-scoped DSH policy and writable-root extensions have
   not established isolation for a process replaying arbitrary project code.
   Do not use a full-access live session to execute staged tests.
3. Connect qualified staged replay to the production lifecycle:
   host-issued proof, bounded repair, actual re-RED, independent review,
   GREEN, native single-file CAS publication with receipt invalidation
   before replacement, post-publication verification and restart recovery.
   Existing fixture success is useful evidence, not authorization for IPM.
4. Complete provenance before enabling cross-run semantic cache; optional
   FsCheck/Stryker qualification and comparable performance measurements;
   independent DeepSeek implementation review.

No new dependency, no policy/ACL relaxation, no changes to IPM or main.

## 2026-12-02 Windows retest of restricted proposal and input guard

Archive DSH-Retest-20261202-123224.zip: CRC valid, 26 check manifests,
84/84 listed artifacts verified, 16 TRX reports. Windows regression
350/350, native DSH 24 passed / 1 Knowledge MCP skipped, zero failures.
The new actual DSH tool-registry restriction test passed. This establishes
scope masking and the regression suite, not full staged process isolation.
Roslyn/graph canary passed (SDK 10.0.400, 7 invocations, 2 projects,
132 input files). Systematic Native: 1 pass / 6 failures (five NUnit
scenarios and parent). All five stopped during pre-replay semantic build
on a noncanonical compiled test target error; no publication reached.
The retained evaluated test provenance uses lowercase Windows drive
letters (c:/...), while native realpath supplies canonical C:\\... . The
new strict comparison did not account for that existing normalization.

Corrective change 90ce988226a8c36bb9bba5633033dd88852b279c permits only
the difference in Windows drive-letter case. The requested file is
lstat-checked before canonicalization, the original and canonical stat
identities must match, and the canonical path must remain within the
workspace. Different directory/filename spellings, symlinks, junctions,
short-name aliases and out-of-scope targets remain rejected. Regression
c5eeeb716d6d483e986231cb951b093cd718397e covers both drive-letter
spellings, a real redirected directory, leaf symlinks and the actual
Windows-drive alternate spelling when run on Windows. Reconstructed
both changed files from the supplied source archive and verified exact
Git blob SHA matches. Actual Linux Node 22.16.0 targeted semantic-output
suite 5/5 passed; Windows-specific filesystem branch and native SDK
replay await retest. No additional full regression or native DSH run
required solely for this change. Production replay/publication and
cross-run cache acceptance gates remain unchanged. Main untouched.

## 2026-12-02 Windows confirmation of drive-letter correction

Archive DSH-Retest-20261202-131703.zip, tested revision c7898e49be504a389123097d407f07070a554dbc as instructed (archive does not independently attest the Git revision). ZIP CRC valid, 151 entries, 32 check manifests, 118/118 listed byte counts and SHA-256 hashes match. All 27 TRX reports parse; 15 expected failed runs, 12 passing runs; 56 executed rows (41 passed, 15 expected failures), zero timeout, abort, error or not-executed counters. Systematic Native 7/7 passed, zero skipped or cancelled, total 244.126 s. SDK 10.0.400, Roslyn 5.9.0.0, seven invocations, two graph projects, 132 inputs, 7,112,656 bytes. All five NUnit scenarios passed the fixture publication and subsequent live GREEN assertions. Calculator 49.78 s; parser 45.25 s; JSON 49.45 s; async 44.23 s; multi-class 43.34 s. No comparable sustained speedup claim. This confirms the native drive-letter fix in the exercised replay path; the dedicated new Windows junction unit test was not separately executed in this archive. Prior Windows regression 350/350 and DSH Native 24 passed / one Knowledge MCP skip apply to the preceding revision. No new production code change in this report. Full arbitrary build closure, independent process isolation, production replay/publication, cross-run caching, optional FsCheck/Stryker and independent implementation review remain outstanding. Do not merge or enable live publication on the strength of fixture qualification alone.
