# Systematic TDD qualification and independent review

## Implementation continuation · 2026-12-03

The current four-gate snapshot and resume instructions are in
[CONTINUATION.md](CONTINUATION.md). Functional and security qualification
advance independently. The Host policy, publication tests, native
fixture, DSH child and packaging are discussed in
[Workstream A](WORKSTREAM-A-STATUS.md) and
[Workstream B](WORKSTREAM-B-STATUS.md).

| Gate | Status at handoff | Evidence |
| --- | --- | --- |
| Functional implementation | BLOCKED | Authored repair phases, persistent reservations and publication guards are security-unqualified. Production still ends at proposal persistence. |
| Real DSH/model-driven qualification | BLOCKED | A genuine DSH child exercised deterministic structured output. The local model smoke and complete lifecycle carry separate evidence. |
| Windows security qualification | BLOCKED | Prior native AppContainer evidence is scoped. Private staging, effective token access and publication concurrency are open. |
| Packaging and offline qualification | NOT QUALIFIED | Supported Node, direct publication coverage and both driver unit checks passed. Use the current packet to verify full archive execution for the exported HEAD. |

Production replay and trusted cross-run acceptance remain disabled.
Independent DeepSeek implementation review is outstanding.

## Windows run on 2026-12-03

**BLOCKED.** Native Windows fixtures established private
SDK restore, compilation, test execution, cancellation, and transaction
recovery evidence. The production host still routes a frozen-test defect
to a read-only proposal. Replay authority, cross-run acceptance reuse,
the real model-driven repair, and independent DeepSeek review remain
release gates.

The reviewed starting revision was
`67362db168331f54f47b00855c0286799940e5af`. The Windows implementation
commits are on `codex/dsh-systematic-tdd` and include
`4a453db0de2a9dba00f4e5ad2973c3906b6daeb8` (host and fixture evidence),
`5092b6633a81087243417854520c16969872c3f0` (archive installation),
`0c1428a5fd665f90c6449dce387057f9190c08e9` (NUnit async fixture), and
`4e35d0dc54fce65971ebcfefe082ae49114762e1` (fingerprint teardown),
`9b6886bdbcec962dcde3a9854ab459acc61260dc` (registry, inherited handles,
and PID checks), `089b74b6f3bc4dfd6228bc29babeefeacd039806`
(qualification source identity), `6331156c28ae7988c60fda7aa60ed7209fe47c2b`
(conditional MSBuild hook rejection), and `d91415f58afc94433d86c449e53a206c7af58808`
(recovery barriers). The final code revision tested was
`0f268ae124ce09a995ea4ec55e48787247cd8235` (immediate Job Object membership).
The run used Windows x64 build 26300, PowerShell 5.1.26100.9818 and
7.6.9, .NET SDK 10.0.404, Node 24.19.0, and npm 11.17.0. npm emitted
EBADENGINE because the checkout requires Node ^24.22.3 or >=26.13.1.
The clean offline runtime install and engineering import succeeded on
the available Node. IPM access consisted of read-only fingerprint and
inventory operations.

### Final gate status

| Gate | Status | Windows evidence or outstanding condition |
|---|---|---|
| FINAL-01 | PASS | SDK binlog replay and evaluated graph bound three Csc invocations and a source generator. Prepared VSTest bound to observed inputs and outputs. The Unicode and space path fixture rejected an introduced external source. |
| FINAL-02 | BLOCKED | The host compares observed RED/GREEN inputs and selected environment settings. Enforced pre-build, runtime, and toolchain closure is pending. |
| FINAL-03 | PASS | The historical AclSandbox NO-GO applies. AppContainer is the selected qualification backend. |
| FINAL-04 | BLOCKED | The native AppContainer workload, private testhost, local network, registry and inherited-handle canaries, exact job membership of the exercised descendants, cancellation, controller crash, and exact profile deletion passed. Atomic grant-time alias safety requires additional evidence. |
| FINAL-05 | BLOCKED | Host lifecycle emits a read-only proposal. The fixture-controlled adapter exercised real .NET phases and publication with an authored independent oracle. |
| FINAL-06 | BLOCKED | Native crash tests covered reservation, partial checkpoint materialization, durable intent, replacement, and receipt. Startup checks orphan and missing journals across run IDs. Remaining phase interrupts and production concurrency enforcement require qualification. |
| FINAL-07 | BLOCKED | Restart, corruption, capacity, and concurrent writers were exercised for advisory storage. Prepared outputs have a run-local seal. Qualified cross-run acceptance reuse is pending. |
| FINAL-08 | BLOCKED | The native DSH-package lifecycle acceptance suite and both native replay matrices passed. A real model-driven frozen-test repair remains unverified. |
| FINAL-09 | OPTIONAL SKIPPED | FsCheck.NUnit was absent from the local package and HTTP caches. See historical Linux evidence below. |
| FINAL-10 | OPTIONAL SKIPPED | No Stryker executable or global tool was available. See historical Linux evidence below. |
| FINAL-11 | BLOCKED | Independent DeepSeek implementation review remains outstanding. |

| Gate | Status | Windows evidence or outstanding condition |
|---|---|---|
| TDD-01 | BLOCKED | The historical analyzer matrix and its listed gaps still apply. |
| TDD-02 | PASS | The SDK Roslyn fixture observed scoped overloads and rejected the evaluated transitive project hook configuration after proving its effect on compilation. |
| TDD-03 | PASS | Host regression tests exercised actual RED contracts, frozen inventory, and the independent verification gate. |
| TDD-04 | PASS | Host tests cover production repair, ambiguous/infrastructure outcomes, and the current read-only test proposal route. |
| TDD-05 | BLOCKED | Fixture checkpoint replay accounted for dirty, new, and removed paths. Production replay eligibility depends on FINAL-02. |
| TDD-06 | BLOCKED | Native fixture publication and journal recovery passed the exercised cases. Production publication depends on FINAL-04 through FINAL-06. |
| TDD-07 | BLOCKED | Run-local reuse requires fresh inputs and binaries. Cross-run acceptance depends on FINAL-07. |
| TDD-08 | OPTIONAL SKIPPED | Stryker was unavailable offline. |
| TDD-09 | OPTIONAL SKIPPED | FsCheck.NUnit was unavailable offline. Deterministic requirement properties were exercised in the native fixture. |
| TDD-10 | BLOCKED | Windows fixture suites and benchmarks are recorded below. Full release acceptance and independent review remain pending. |

### Native boundary and recovery

`npm run test:appcontainer-isolation` used the isolated .NET 10 fixture.
It verified the actual AppContainer SID, zero capabilities, private
workspace/temp writes, pre-grant hard-link and junction rejection, and
denial of external writes and writes to the private toolchain/feed.
The native controller and nested child ran under the restricted token.
The VSTest process used the private `dotnet.exe` and private .NET runtime,
ran two tests, and emitted TRX. The host supplied a disposable credential
canary, and the restricted process reported it absent. The restricted
process made no connection to a host-verified loopback listener within
the three-second budget. This measurement applies to that listener and
timeout. The restricted process could neither read the disposable
registry canary nor open it for write. The launcher inspected the
suspended child for a deliberately inheritable file handle and confirmed
the canary handle was absent. Cleanup removed the exact canary registry
key.

The initial host run encountered Windows' substitution of
`LOCALAPPDATA`. Binding it inside the restricted process and copying the
installed ASP.NET Core and Windows Desktop .NET 10 reference packs
resolved the private restore error. The first crash experiment lost its
settlement observation when its launcher exited. The controller now owns
the supervisor observation independently of the disposable process it
terminates. The corrected cancel and crash tests both returned exit 124
and the supervisor's `done=C` marker. The run rejected duplicate profile
creation and a mismatched cleanup SID, deleted the exact matching
profile, and removed the completed fixture. The observer could no longer
find the recorded parent and descendant PIDs after either settlement.
The workload and its canary descendants queried their immediate job,
found the expected supervised controller PID, and observed kill-on-close
with both breakaway flags clear.
[Microsoft Win32 Job Object query reference](https://learn.microsoft.com/en-us/windows/win32/api/jobapi2/nf-jobapi2-queryinformationjobobject)

The earlier interrupted run retained its job-control directory and fixture.
The four recorded PIDs and command lines for that fixture were absent.
The hash-checked supervisor owns a kill-on-close job and does not inherit
that job handle into children. The retained helper verified and deleted
the journaled profile, and its deletion receipt is available. The shell
policy denied removal of the retained disposable filesystem aliases.
The old fixture and control directories remain as diagnostic artifacts
under `%TEMP%`: `dsh-appcontainer-pilot-PKp7Md` and
`dsh-qualification-cancel-JKMGFb`. Three earlier timeout test control
directories lack an arm marker. The supervisor requires that marker before
starting a child.

`npm run test:native-publication-recovery` terminated a disposable
controller before reservation, after reservation, during materialization,
after intent, after replacement, and after receipt before reservation
completion. The inspector classified
`not-replaced`, `replaced-unverified`, and `recorded-completion` as
appropriate. Startup found unfinished reservations and publication
journals, and subsequent live edits remained intact. The Windows replacement checks the input before
File.Replace and verifies the actual backup afterward. The current
concurrency model relies on cooperating Harness writers using a workspace
lock. External writers can race replacement. Recovery preserves the
backup and requests explicit operator resolution.

### Mandatory suites

Node counts include parent tests when the runner counts them. The
NUnit matrix used NUnit 4.5.1, NUnit.Analyzers 4.7.0, NUnit3TestAdapter
6.2.0, and Microsoft.NET.Test.Sdk 17.14.1 from the local cache and
vendored feed. Windows NUnit 4.5.1 exposed a version difference in
`ThrowsAsync`. The corrected fixture awaits the subject and checks the
exact exception type. The complete rerun passed.

| Command or check | Passed | Failed | Skipped | Scope |
|---|---:|---:|---:|---|
| `npm test` | 366 | 0 | 0 | Host regression suite. |
| `npm run test:unit` | 159 | 0 | 0 | Unit suite including Windows fingerprint behavior. |
| `npm run test:native` | 18 | 0 | 7 | Native DSH-package suite at default settings. |
| `DSH_DOTNET_ACCEPTANCE=1 npm run test:native` | 24 | 0 | 1 | Native .NET repair cases enabled. The optional Knowledge MCP case skipped. |
| `npm run test:library` | 2 | 0 | 0 | Installed library entry points. |
| `npm run test:acceptance` | 1 | 0 | 0 | Native host lifecycle and actual .NET checks with a deterministic test provider. |
| `npm run test:systematic-tdd` | 62 | 0 | 0 | Host and policy regressions. |
| `npm run test:systematic-native` (xUnit) | 8 | 0 | 0 | Six native replay scenarios and the actual Roslyn fixture. |
| `npm run test:systematic-native` (NUnit with publication) | 8 | 0 | 0 | Six native fixture publications followed by fresh GREEN, plus Roslyn. |
| `npm run test:final-unit` | 12 | 0 | 0 | Provenance, advisory cache, publication recovery, and grant-tree unit tests. |
| `npm run test:compiler-provenance` | 1 | 0 | 0 | Actual compiler and generator observations under a Unicode/space path. |
| `npm run test:appcontainer-isolation` | 1 | 0 | 0 | Windows fixture wrapper. VSTest ran two tests with TRX inside the container. |
| `npm run test:coverage` | 366 | 0 | 0 | 92.36% lines, 81.65% branches, and 91.42% functions. |
| `npm run test:coverage:critical` | 189 | 0 | 0 | Existing V8 threshold passed. |
| `npm run test:coverage:critical:per-file` | 189 | 0 | 0 | Existing per-file targets reached 100%. The rerun followed a background Git teardown fix. |
| `npm run test:coverage:systematic-critical` | 123 | 0 | 0 | New scope measured 83.02% lines, 71.72% branches, and 93.50% functions. |
| `npm run test:native-publication-recovery` | 7 | 0 | 0 | Native replacement and six controller-crash barriers. |
| `node --test tests/semantic-facts-native.test.ts` | 1 | 0 | 0 | Actual host rejected a hook that only takes effect outside ProjectGraph evaluation. |
| `node --test tests/frozen-proposal-native.test.ts` | 1 | 0 | 0 | Native DSH child with structured read-only proposal capability. |
| `npm run test:windows-qualification-driver` (Windows PowerShell 5.1 and PowerShell 7.6) | 4 | 0 | 0 | Real command failures, all-skipped suite, cleanup stop, and archive/Git identities. |

### Requirement completion matrix

| Requirement | Status | Evidence or open work |
|---|---|---|
| Windows tools and offline installation | PASS | Vendored npm runtime and development packages installed from an extracted source ZIP. The engineering entry imported. |
| Archive and Git driver modes | PASS | Both identity modes exercised under Windows PowerShell 5.1 and PowerShell 7.6. Archive SHA-256 identity is independent of its supplied label. |
| Native AppContainer workload | PASS | Private SDK, restore, build, TRX, token, scoped boundary canaries, and exact cleanup. |
| Full production isolation and dependency closure | BLOCKED | Grant-time alias and arbitrary runtime input closure require further enforcement. |
| Actual compiler RED/GREEN comparison and custom hook | PASS | New external compiler input was rejected. The transitive custom hook fixture affected compilation and the semantic guard declined it. |
| Multiproject checkpoint replay and frozen repair | BLOCKED | Replay, exact test-file publication, and fresh verification passed on fixtures. Production capture and lifecycle still lack repair authority. |
| Transaction recovery | BLOCKED | Three actual Windows interruption points plus corrupt and orphan journal tests passed. The full production interruption matrix remains open. |
| Semantic cache | BLOCKED | Advisory cache and within-run seals passed their scoped tests. Cross-run acceptance requires a qualified reproducible profile. |
| Optional integrations | OPTIONAL SKIPPED | The required optional local packages/tool were unavailable. |
| Performance | BLOCKED | Windows synthetic and read-only IPM measurements are recorded. Full-profile production timing remains unavailable. |
| Review and release | BLOCKED | Local self-review and review assignment are recorded. Independent DeepSeek implementation approval remains pending. |

### Mandatory blockers and review assignment

| ID | Reproduction and cause | Dependent gate |
|---|---|---|
| WIN-BOUNDARY-01 | `npm run test:appcontainer-isolation` covers the fixture's allow/deny and job canaries. The controller's pre- and post-grant private tree inventories do not make path-based ACL grants atomic. Supported concurrent staging conditions remain unqualified. | Production isolation and repair authority. |
| TDD-CLOSURE-01 | `npm run test:compiler-provenance` reports `closureQualified:false` for the actual multiproject fixture. The compiler and ProjectGraph records are post-build observations. They omit arbitrary runtime and custom-target access. See `src/compiler-provenance.ts` and `src/engineering.ts`. | A qualified profile, replayable production checkpoints, and trusted cross-run cache reuse. |
| TDD-LIFECYCLE-01 | `node --test tests/frozen-proposal-native.test.ts` exercises the real scope-restricted DSH child. `src/lifecycle.ts` still terminates the test-defect branch with an `unverified-proposal` when configured. | Autonomous repair, a full production crash matrix, and live fresh verification. |
| REVIEW-01 | The Desktop install locations, installed applications, executable discovery, configured environment variable names, and local model inventory revealed no usable DeepSeek Desktop or independent DeepSeek reviewer. The local Ollama endpoint returned `qwen3.5:2b`. | Independent implementation approval and final real model-driven acceptance. A configured compatible runtime and independent DeepSeek review channel are required to exercise those external gates. |

The independent reviewer should trace the candidate from the revision
above, reproduce the archive and Git driver checks, review every status
listed here, and cite file/line and raw fixture evidence for each
finding. Give a separate verdict on native isolation, production
authorization, provenance completeness, journal recovery, and cache
eligibility. The extended review assignment below contains the original
review areas. The historical architecture decision is separate from
implementation approval.

### Local implementation review

- The read-only proposal capability can produce structured candidate text.
  Scope tests exercise the actual DSH child tool boundary. Production replay
  still requires a qualified host adapter, and persisted JSON proof bytes
  carry audit history only.
- The GREEN check compiles afresh when RED has compiler provenance, links
  accepted test receipts to the prepared output seal, and rechecks the
  RED external files around the execution. The comparator accounts for the
  declared production source paths. SDK observations remain advisory.
- The semantic hook preflight checks both evaluated values and declarations
  in the evaluated imports. The native conditional fixture proves that
  a hook dormant during ProjectGraph can alter ordinary compilation, then
  verifies the actual host issues no semantic compilation receipt for it.
- Repair reservations remain unfinished if staging or disposal cannot be
  confirmed. Startup correlates publication and repair journal records
  and checks durable artifacts. Supported cooperative writers serialize
  through the workspace lock. Recovery on a conflict preserves the evidence
  and requires explicit operator reconciliation.
- The driver records the archive's source identity before and after its
  run. Its ZIP contains permitted fixtures and a checksum manifest.
  Diagnostic archives and the selected notes omit raw binlogs and IPM content.

### Performance

The 38,000-file Windows fingerprint A/B compared the same fixture,
settings, and repetition count on this machine. Median clean time was
27.13 s legacy, 5.34 s combined, and 3.55 s directory batching. Dirty
median time was 28.00 s, 5.38 s, and 3.59 s respectively. Directory
batching was 7.63× faster clean and 7.80× faster dirty. The directory
arm's p95 remained above 3.6 s in both cases. Every IPM fingerprint
sample refused the workspace because the ignored local NuGet cache
contained a .NET build input. IPM inventory remained readable. The IPM
measurements establish rejection latency and inventory timing only.
The read-only Git inventory returned 81 paths in six samples. Median
elapsed time was 101.7 ms. In-memory selector and classifier results are
separate from workspace I/O and are included in the benchmark evidence.

The native Unicode fixture measured 2.21 s for separate ProjectGraph and
binlog subprocesses and 1.54 s combined, with equal outputs. Prepared
compilation and the sealed no-build test took 24.25 s and 10.12 s in
that run. The private net10.0 copy contained 692,014,372 bytes, down from
1,453,229,054 bytes in the earlier mixed-version copy. These are copy
sizes. End-to-end variants used different reference-pack inventories
and are unsuitable for a runtime speedup claim. One run uses the same
private toolchain for workload and both cancellation cases. Cross-run
immutable toolchain reuse remains unqualified.

The final native AppContainer run measured 12.89 s to prepare the
private copy, 1.95 s for restore, 5.51 s for build, and 2.29 s for test.
The recovery and NUnit/xUnit fixture diagnostics contain elapsed time
records for the exercised scopes. Real model Verification, production
publication, and production end-to-end timings remain unqualified.

### Source archive and commit evidence

The extracted ZIP from `d91415f58afc94433d86c449e53a206c7af58808`
contained no Git metadata. Production install, engineering entry import,
development install, and final-unit tests all exited zero. Both installs
used separate empty npm caches and the vendored tarballs.
The exported source ZIP SHA-256 was
`303c31046356efaa39f31346d37b454086e0a657b1f23a44207396530dec7305`.
The full sequential PowerShell 5.1 run used the earlier source archive
labeled `5092b6633a81087243417854520c16969872c3f0`. Its manifest identity
was `sha256:87d89b6897c84e77f4d3fcdd0949a18f3cdb70bdf93ab824e0ef0cc5bddeb1de`.
The driver recorded 17 passing stages and two optional skips, and exited
1 when the pre-fix NUnit async fixture hit compiler error CS1061. It
retained the diagnostics and finished the evidence ZIP. Separate
current-source runs verified the corrected NUnit suite, the expanded
AppContainer fixture, and the additional fault-injection tests.

GitHub requested authentication during the branch push check. The
implementation is recorded in local commits on `codex/dsh-systematic-tdd`.

The offline source driver, archive SHA-256, test counts, diagnostics,
fixture TRX, receipts, and benchmark details are in the Windows evidence
package. The [setup guide](README.md) covers enablement and recovery.

## Historical Linux candidate and qualification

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
