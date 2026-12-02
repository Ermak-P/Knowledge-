# Systematic TDD qualification and independent review

The candidate begins at `6c607d2a5188b4688b2e6d5edd7f6f654025f951`.
Implementation and qualification commits are
`142738cd1f8aa79843f5d67b08d8377d4d43d64d`,
`69bf6978db3d9388decb3d385815dc6458ac022f` and
`ffadf82deca6cc2407ac237da29206277aba6314` on
`codex/dsh-systematic-tdd`. The execution host was Linux x64 with Node
24.22.3, .NET SDK 10.0.400, and locally installed PowerShell 7.6.0. The
AppContainer helper built offline with zero warnings and errors. Its
Windows OS checks require a separate native run. Live repair remains
blocked under the existing host policy.

## FINAL-01 through FINAL-11

| Gate | Status | Evidence and remaining condition |
|---|---|---|
| FINAL-01 | PASS | The opt-in RED runner logs the actual Csc build, replays it through SDK APIs, binds the result to ProjectGraph, verifies SHA-256, and rechecks the prepared test input/output seal. A real three-project Linux fixture verified three compiler invocations, 211 compiler files, 349 observed files, four emitted generator files, actual test results, and rejection of external import drift. The Windows form of the command awaits qualification. |
| FINAL-02 | BLOCKED | Workspace fingerprints and tombstones cover observed dirty, new and deleted inputs. The new receipt covers actual compiler files and option digests, graph imports and references, plus observed NuGet assets and lockfiles. The test output seal covers the output directories. Complete pre-build closure, environment, SDK resolver and arbitrary runtime reads are unqualified. |
| FINAL-03 | PASS | The earlier AclSandbox run remains NO-GO for autonomous repair. The previous run documented nested EPERM and a writable pre-grant hard link. The current candidate preserves that decision. |
| FINAL-04 | BLOCKED | Native Windows AppContainer restore, build, test and cleanup need a run on Windows x64. The pilot now checks the exact private testhost, parses its TRX row, measures phases, and exercises controlled cancellation and the Job Object supervisor's parent-death path. General network, registry, inherited handle, concurrent grant and failure cases remain unqualified. |
| FINAL-05 | BLOCKED | Controlled repair remains bound to dedicated fixtures. The production host can emit a read-only proposal after diagnosis. Enabling mutation and publication requires a qualified closure, isolated Testing adapter, independent review and trusted post-publication checks. |
| FINAL-06 | BLOCKED | Reservation inspection is read-only and reports pending ledger locations. Existing unit tests cover interrupted replacement, conflicts, corruption and incomplete intent with real files. The new revision still requires native File.Replace fault tests, Windows crash evidence and qualification of recovery. |
| FINAL-07 | BLOCKED | Persistent diagnostic entries are hashed, advisory-only and bounded across concurrent writers. Tests cover changed provenance keys, disk limits, subprocess reopen, corruption and interruption. Cross-run acceptance reuse requires a separate proof of dependency closure. |
| FINAL-08 | BLOCKED | Native Linux fixtures exercise real .NET and TRX. The new collection case and three-project compiler case extend fixture coverage. Windows publication, AppContainer, native DSH Desktop, and the full acceptance scenario set remain pending. |
| FINAL-09 | PASS | The opt-in Linux NUnit suite ran FsCheck.NUnit 3.6.0 for calculator and JSON. The properties passed on the correct implementation and each rejected its known mutant. The fixture keeps the NUnit analyzer enabled. |
| FINAL-10 | PASS | Stryker.NET 4.16.0 finished the opt-in Linux calculator run after trusted fixture GREEN. It killed one mutation in Subject.cs and reported one ignored mutation outside scope. The 61.380 s test phase used a 180-second limit, one worker, JSON reporting and no online version check. |
| FINAL-11 | NOT RUN | This packet contains the local implementation review and the independent review assignment. Independent DeepSeek implementation review is pending. |

## TDD-01 through TDD-10

| Gate | Status | Evidence and remaining condition |
|---|---|---|
| TDD-01 | BLOCKED | The earlier native analyzer matrix and known gaps remain in the [qualification history](../tdd-01/SYSTEMATIC-TDD-IMPLEMENTATION.md). Current regression tests for the matrix passed. Full analyzer review remains open. |
| TDD-02 | PASS | Native Roslyn canary demonstrated scoped overload facts, seven invocations and source drift rejection. |
| TDD-03 | PASS | Independent RED review and rejection contracts passed the Linux regression suite. Installed Windows DSH Desktop acceptance is separate. |
| TDD-04 | PASS | Regression coverage checks production-defect routing, scoped independent diagnosis, and a blocked or read-only result for an unqualified repair. |
| TDD-05 | BLOCKED | Checkpoint materialization succeeded for declared fixtures. The live checkpoint stays replay-ineligible until FINAL-02. |
| TDD-06 | BLOCKED | Proof consumption and attempt limits are persistent. Fixture replay and journal inspection have tests. Live publication and recovery depend on FINAL-04–06. |
| TDD-07 | BLOCKED | Prepared outputs have an exercised per-run seal. Persistent diagnostics remain advisory pending FINAL-07. |
| TDD-08 | PASS | Stryker calculator canary passed. Its result remains advisory. |
| TDD-09 | PASS | Both property and negative controls passed in the opt-in NUnit fixture suite. |
| TDD-10 | BLOCKED | Available suites ran on Linux. Release acceptance still depends on Windows, comparable workload measurements and independent implementation review. |

## Test results

Counts include Node parent tests where the runner counts them. Suite
durations are wall-clock observations and are affected by concurrent SDK runs.

| Command | Status | Result |
|---|---|---|
| `npm test` | PASS | 358 passed, 6 skipped, 21.695 s. Baseline before changes had 355 passed and 6 skipped. |
| `npm run test:unit` | PASS | 151 passed, 6 skipped, 26.385 s. |
| `npm run test:native` | PASS | 18 passed, 7 skipped, 51.665 s. Native DSH package tests on Linux. |
| `npm run test:library` | PASS | 2 passed, no skips, 13.085 s. |
| `npm run test:acceptance` | PASS | 1 passed, no skips, 140.935 s. Real DSH shell, .NET/TRX, linked tests, stale workspace and cancellation. The run retained 17 check manifests and 10 parsed TRX files. All 51 artifacts matched their recorded byte counts and SHA-256 hashes. |
| `npm run test:systematic-tdd` | PASS | 60 passed, no skips, 11.570 s. |
| `npm run test:final-unit` | PASS | 12 passed, no skips, 7.171 s. |
| `npm run test:systematic-native` (xUnit) | PASS | 8 passed, no skips, 573.804 s. Includes six replay scenarios and the separate Roslyn canary. |
| `npm run test:systematic-native` (NUnit with FsCheck) | PASS | 8 passed, no skips, 544.026 s. Includes all six replay scenarios, both property canaries and the separate Roslyn canary. |
| `npm run test:compiler-provenance` | PASS | 1 passed, no skips, 153.444 s. The runner also verified the selected SDK's Roslyn binary appeared in the sealed inventory. |
| `npm run test:appcontainer-isolation` | NOT RUN | The platform check skipped its only test. C# compilation and PowerShell syntax/platform checks passed. |
| `npm run test:coverage` | PASS | 358 passed, 6 skipped, 14.461 s. 92.51% lines, 81.99% branches, 91.85% functions across included sources. |
| `test:coverage:critical` and `test:coverage:critical:per-file` | PASS | 100% lines, branches and functions on the existing critical targets after adding selector cases and including the existing RED controller tests. |

## Performance

The implementation runs ProjectGraph evaluation and binlog replay in one
MSBuild subprocess and compares its output with the two-process baseline.
The two-project run measured 1,302 ms separately and 926 ms combined
(29% lower). Two three-project runs measured 5,156 → 3,970 ms and
3,803 → 1,699 ms (23% and 55% lower). Each comparison used the same binlog
and project for the two arms and verified matching observation output.
The final three-project run measured 45.1 s for prepared compilation and
12.3 s for the sealed, no-build test. Different concurrent SDK workloads
affected elapsed times across runs.

The 38,000-file fingerprint benchmark reported clean median 3,708 ms and
p95 6,952 ms. Dirty median was 4,643 ms and p95 8,525 ms. All samples
completed. This was the Linux `auto` strategy under concurrent test load.
The existing inventory A/B and the raw measurements are included in the
diagnostic logs. At 38,000 synthetic rows, the existing indexed selector
algorithm took 3.15 ms with 64 selectors against 20.63 ms for the reference.
The indexed path classifier took 44.28 ms with 16 test projects against
408.95 ms for the reference. IPM fingerprint and end-to-end measurements
remain pending.

The historical AppContainer run copied 1,087,929,855 bytes. The new pilot
records copy, restore, build and test times, and uses the same private SDK
copy for the workload, cancellation and controller crash canaries. Safe
reuse across independent AppContainer runs remains unqualified. Production
staging, live publication and model Verification timing also require the
target environment.

## Deliverables

| Requested deliverable | Status | Location or boundary |
|---|---|---|
| Working branch implementation | BLOCKED | The two implementation commits cover the verified subset. Windows isolation, complete provenance and live repair remain open. |
| Committed changes | PASS | The candidate code and qualification packet are committed on the working branch. |
| Clean working tree | PASS | The run left only ignored tooling and generated artifacts outside tracked source. |
| Updated documentation | PASS | [Setup and qualification history](README.md). |
| Enablement guide | PASS | [Overlay settings](README.md#enable-systematic-tdd-observation). |
| Diagnosis and recovery guide | PASS | [Journal and fixture procedures](README.md#inspect-a-blocked-run-and-recover-manually). |
| Qualification results | BLOCKED | Linux results are recorded with their scope. Native Windows acceptance is pending. |
| Performance report | BLOCKED | MSBuild and Linux fingerprint/inventory measurements are recorded. Windows and real IPM timings are pending. |
| Reuse assessment | PASS | See below. |
| TDD and FINAL matrices | PASS | Both matrices above show verified and outstanding gates. |
| Remaining risks | PASS | The gate tables and review assignment record outstanding conditions. |
| Independent review assignment | PASS | The request below identifies the candidate, evidence and acceptance conditions. |

## Reused components

| Component | Use |
|---|---|
| SDK Microsoft.Build and Roslyn | ProjectGraph and BinaryLogReplayEventSource, TaskParameterEventArgs, SDK-matched analyzers and prepared build outputs. |
| DSH Shell, Windows Job Object, SDK CLI | Same host-owned runner and process scope for build, evaluation and test. |
| VSTest, TRX parser, stalegreen, dsh-verification | Actual test row identity, workspace seals, independent checks, freshness and invalidation. |
| Native task assembly and recovery journals | Existing single-file File.Replace transaction and read-only inspector. |
| .NET and Node standard libraries | SHA-256, bounded files, process launch, diagnostic storage, and exclusive writer lock. |
| Local NUnit, xUnit, FsCheck and Stryker | Existing fixtures and opt-in tooling. Workspace startup requires no added package. |

## Request for independent DeepSeek review

Review the diff from `6c607d2a5188b4688b2e6d5edd7f6f654025f951` through
the candidate on `codex/dsh-systematic-tdd`. Cite the commit, file and code
location for each finding. Treat the preceding architecture approval and
earlier Windows runs as historical evidence bound to their own revisions.
Use the ZIP application logs and SHA-256 manifest to corroborate current
observations. The Windows driver in the [setup guide](README.md) supplies
the remaining native evidence.

1. Trace `src/engineering.ts`, `src/dotnet.ts`, `src/windows-job.ts`,
   `src/tdd.ts` and the SDK probes. Review exact Csc/report provenance,
   temporary artifacts, argument handling, budgets, the no-build receipt
   and RED external input checks before and after GREEN.
2. Review `src/compiler-provenance.ts` and `src/observed-input-seal.ts`.
   Identify reads outside the declared observation. Check unsupported
   profiles and any route from observational evidence to repair authority.
3. Review `src/systematic-tdd-policy.ts`, `src/tdd-checkpoint-store.ts`,
   `src/controlled-test-repair.ts`, `src/test-publication.ts` and
   `src/publication-recovery.ts`. Trace proof issuance, the two-attempt
   limit, invalidation before replace, the backup, fresh acceptance and
   races or failures before and after each durable record.
4. On Windows compare the actual AppContainer token and Job membership
   at the root, testhost and descendant. Evaluate grants on the disposable
   trees, alias and concurrent-change cases, profile creation/deletion
   failure and cleanup after cancellation or controller death. Examine
   network, registry and inherited handles as separate guarantees.
5. Verify the fixture and optional test results against their distinct
   scopes. Review the local code using current tool versions and require
   a repeatable target-machine benchmark for any production speed claim.

Return a status of PASS, FAIL, BLOCKED, NOT RUN or OPTIONAL SKIPPED by gate
with findings, reproducible supporting evidence and unresolved conditions.
Give a separate release authorization verdict. The local verdict is
BLOCKED for production autonomous repair.
