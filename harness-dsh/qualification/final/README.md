# FINAL qualification — approved architecture, not production authorization

DeepSeek approved the architecture and the order: SDK binlog API before
StructuredLogger, existing DSH AclSandbox before AppContainer, no Git
worktrees, no ACL changes to IPM, SHA-256, and no cross-run acceptance cache
until complete provenance is qualified.

## Current qualification and setup

See [historical review and evidence](https://github.com/Ermak-P/Knowledge-/blob/4f5978e2b2ed00435872c222c222a713f8f3d17b/harness-dsh/qualification/final/REVIEW.md) for the implementation revision,
TDD-01–10 and FINAL-01–11 statuses, test results, and review criteria. The
entries further down record previous rounds.

### Enable Systematic TDD observation

Use the existing engineering overlay and an approved TDD plan. Compile
`tools/native-tasks/NativeTasks.csproj` with the SDK selected for the workspace.
The project references MSBuild from that SDK. Build it with an empty local
NuGet source and place the resulting `Harness.NativeTasks.dll` in an
operator-controlled directory outside the workspace. For semantic facts,
build `tools/semantic-facts/SemanticFacts.csproj` in the same way and point
`semanticFactsAnalyzer` at its external `Harness.SemanticFacts.dll`. The
analyzer requires evaluated graph inspection. A custom
`CustomAfterMicrosoftCommonTargets` on an evaluated project blocks this
instrumentation before a receipt is issued. See the
[TDD implementation notes](../tdd-01/SYSTEMATIC-TDD-IMPLEMENTATION.md#configuration).

```yaml
experimentalSemanticCompilation: true
experimentalEvaluatedGraph: true
experimentalCompilerProvenance: true
nativeTaskAssembly: 'C:/LLM/HarnessTools/Harness.NativeTasks.dll'
experimentalCheckpointDirectory: 'C:/LLM/HarnessState'
experimentalFrozenTestProposal: true
```

Create the checkpoint parent outside the workspace and protect it as source
data. The model can propose a replacement for operator review after independent
diagnosis. Live autonomous repair requires further dependency closure,
isolation, and lifecycle qualification.

The optional compiler observation covers actual Csc references, sources,
analyzers and generators as compiler inputs, AdditionalFiles, analyzer
configs, compiler option digests, SDK graph imports, observed NuGet assets
and lock files. Selected SDK and Roslyn files are included when present in
the evaluated SDK layout. The prepared test receipt seals evaluated TFM outputs
and output directory bytes. It is valid only within the current run and
requires fresh workspace and input verification. The receipt binds bytes
observed after compilation. GREEN compiles again and compares both observed
inventories, evaluated projects, compiler parameters, and a digest of
selected MSBuild environment settings. The comparison accounts for
authorized production C# source changes and affected SDK project outputs.
Workloads with implicit reads in targets,
generators, resolvers or runtime code still require a proven dependency and
environment profile for replay. Diagnostic cache results remain advisory.

### Run Windows qualification offline

From a clean Git checkout or an extracted source ZIP, use Windows x64,
Windows PowerShell 5.1 or newer, Node, the .NET 10 SDK, and a local NUnit
cache:

```powershell
.\scripts\qualify-systematic-windows.ps1 -NUnitCache 'C:\path\to\local\nuget-cache'
```

Use `npm ci --omit=dev --offline` for a runtime installation or
`npm ci --include=dev --offline` for qualification. The qualification
driver can populate missing test dependencies from the vendored archives.
A checkout report includes the Git revision and working-tree status. An
archive report includes the SHA-256 of the source manifest. If supplied,
`-ArchiveRevision` records the operator's archive label. Git creates
disposable test fixture repositories in both modes.

Optional arguments `-FsCheckVersion 3.6.0` and `-StrykerExe <absolute path>`
exercise already available local tools. The script starts with the AppContainer
test, runs the suites, and exercises native single-file publication in
disposable NUnit fixtures. It packages tool versions, source identity,
durations, sanitized test counters, fixture TRX, and SHA-256 sums. Detailed
failure logs stay in the adjacent output directory. Use `-OutputParent` to
select an existing output directory. The platform gate requires Windows x64.

### Inspect a blocked run and recover manually

For `cleanup unconfirmed`, retain the exact fixture, profile journal and job
control directory printed by the test. Before another native run, establish
settlement of the specific supervised job and reconcile the recorded
AppContainer profile name and derived SID with the created receipt.
Only the matching disposable profile is eligible for deletion after settlement.
Keep partial ledgers where creation or deletion outcome is ambiguous.

On publication failure, retain the reservation, intent, original,
replacement, backup and receipts. Use the inspector with the absolute
workspace and publication journal paths.

```text
npm run inspect:publication -- <absolute workspace> <absolute journal>
```

The inspector exits 2 and reports status and SHA-256 hashes without writes.
Compare the original, candidate and current workspace in a separate directory.
Leave the live file alone for `not-replaced`. For `replaced-unverified`,
`live-conflict` or any damaged journal, resolve the changes as an explicit
operator edit, preserving any independent user edits. Run fresh independent
RED and GREEN on the resolved state. After reconciling the pending reservation
and confirming job settlement, archive the whole old checkpoint store and
explicitly select a fresh `experimentalCheckpointDirectory` for a new run.
Host startup checks reservation and publication journals across run IDs.
An absent or inconsistent partner record blocks new host runs.
`File.Replace` provides a native replacement and backup
for one file. Concurrent independent writers can race the precondition checks,
so the host verifies the backup and the published workspace and retains
records on uncertainty.

For an advisory cache interrupted by a writer crash, keep the cache and
`.writer.lock` while checking for an active writer. After confirming
settlement, start with a new private cache directory or remove only the stale
writer lock. Existing valid entries remain readable during recovery.

## Recorded first implementation round

| ID | Status | Evidence |
|---|---|---|
| FINAL-01 | Pilot implemented | SDK-matched ReadCompilerInputs task uses BinaryLogReplayEventSource and TaskParameterEventArgs. No StructuredLogger dependency. |
| FINAL-02 | Observed provenance implemented | Joins Csc input observations with ProjectGraph and explicitly listed supplementary files, rehashes bytes, rejects incomplete/foreign/conflicting reports. Not a complete dependency closure. |
| FINAL-03 | Native pilot implemented, unrun | Direct public AclSandbox API from an installed package; disposable directories only. Actual restricted child processes and offline test fixture. |
| FINAL-04 | Conditional | AppContainer not implemented yet; assess actual FINAL-03 results first. |
| FINAL-05 | Blocked | No production replay or publication authority until closure and isolation are established. Existing shadow proposal stays available. |
| FINAL-06 | Partial | Read-only operator journal inspector with actual file tests for interrupted replacement, concurrent edits, corrupt journals and missing intent. Native cancellation of the ACL pilot and explicit host recovery clearance still unqualified. |
| FINAL-07 | Advisory storage implemented | Persistent, bounded, SHA-256 checked diagnostics. Actual process reopen and byte drift tested. Never acceptance evidence. |
| FINAL-08 | Native canary implemented, unrun | Existing multiproject locked NuGet fixture plus external props, linked source, AdditionalFiles, actual System.Text.Json source generator and runtime test. |
| FINAL-09/10 | Optional | FsCheck/Stryker qualification still pending. |
| FINAL-11 | Pending | Final independent implementation review, after native evidence. |

## Run Windows pilots

From the updated harness-dsh checkout, using installed Node and SDK:

    npm run test:final-unit
    npm run test:compiler-provenance
    npm run test:acl-isolation

Do not run any more qualification if cleanup is unconfirmed. Preserve the
reported private fixture and job control directory for investigation. Only
send text logs, never the raw binlog: binlogs may contain environment and
build data even with ProjectImports=None. No user project is used.

The ACL test searches normal package directories under this checkout and
the installed Desktop resources. The tested package was not in the
previous vendored archive. If it exists at another actual directory, set
DSH_ACL_PACKAGE_ROOT to that package's absolute directory (the directory
containing package.json). A package only inside app.asar is not accessible
to normal Node through those directory probes. In that case report the
failure; do not install or extract a replacement dependency on the
strength of this pilot. Record the real installed version and entry hash.
The current test is a strict gate, not a fallback to full access.

ACL checks: workspace write, private temp, direct outside write/create/delete,
nested child, actual locked offline restore/build/test with a nested child
from a test, existing hard link and junction after grant, child link creation,
hard link already present at grant time, tempDir:null and protected bytes.
The backend can leave standing grants on disposable workspace roots. These
are never the real IPM or a user repository. Documentation describes partial
write confinement, not read or network isolation; no successful canary alone
certifies arbitrary executable code. Do not weaken sandbox or edit global ACL.
The existing native Job Object supervisor bounds the worker. This round has
not yet qualified deliberate cancellation of this direct API or all child
escape paths.

## Read-only interrupted publication inspection

    npm run inspect:publication -- <absolute workspace> <absolute journal>

The inspector returns a blocked classification, even with a recorded
completion, and checks bytes against intent and receipt. Exit code 2 is
intentional. It does not modify or clear a journal, retry, roll back, or
issue acceptance. A live conflict requires human review and a newly
verified host recovery protocol; never overwrite user edits.

## Local verification

Seven focused Node tests passed, zero failed/skipped, actual Linux
Node 22.16.0 (below supported production engine). Changed compiler
provenance, advisory cache and publication recovery modules/tests were
reconstructed locally, and their Git blob hashes match the branch. The
cache restart test uses a real separate Node process and actual rehashing.
No installed .NET SDK or Windows native package in this execution
environment. C# build, actual binlog replay, source generator and ACL pilot
remain unverified. No full latest-branch regression claim.

## Reuse and limits

- SDK Microsoft.Build.dll / Microsoft.Build.Framework.dll and the existing
  NativeTasks project, rather than adding StructuredLogger. SDK binlog docs:
  https://learn.microsoft.com/visualstudio/msbuild/obtaining-build-logs-with-msbuild
- Existing GraphProbe, observed-input-seal, SDK Roslyn, offline fixture
  packages, native job supervisor; no custom binlog file-format parser.
- DSH public AclSandbox (if installed and compatible), no new sandbox
  dependency. Its documented partial boundary:
  https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sandbox/sandbox-windows-acl/README.md
- Existing canonical evidence and SHA-256; bounded file/JSON cache. No
  Akavache or SQLite dependency. Diagnostic-only, not consumed by lifecycle.
- Existing File.Replace transaction journal, separate read-only inspector.

Post-build Csc parameters cannot establish all file reads by custom tasks or
generators, generated in-memory source text, arbitrary environment/registry
inputs, or runtime closure. Do not promote the observation or its cache into
DefectProof authorization. Production publication remains disabled. Main
and user IPM unchanged.


## Windows pilot result — 2026-12-02

DSH-Final-20261202-173740.zip: three text logs, ZIP CRC valid.
FINAL unit 7/7 passed (339 ms total); compiler provenance native 1/1
passed (9.632 s total), actual SDK 10.0.400, two Csc invocations,
206 compiler input files, 341 observed files, four emitted generator files,
System.Text.Json generator and external import drift rejection confirmed.
The logs are not a complete input inventory or revision attestation.
This qualifies the SDK binlog reader on the exercised fixture without
StructuredLogger; closureQualified remains false.

ACL pilot failed at package discovery before sandbox initialization.
No AclSandbox process, ACL grant, build or isolation canary ran. The five
tested package-directory paths did not exist or did not identify the
package. This is an availability blocker, not evidence that confinement
works or fails. Next step: inspect the installed Desktop ASAR header and
actual package layout read-only. Do not run the production repair or
weaken security, and do not rerun the successful compiler and unit pilots
merely because ACL discovery failed. AppContainer remains conditional
pending availability/compatibility assessment.


## Installed Desktop ASAR loader — 2026-12-02

The operator's read-only probe confirmed the package at
`resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-sandbox-windows-acl`,
version 0.2.2-rc.5, with bundled koffi 3.1.1. The Desktop executable
successfully loaded the actual package with ELECTRON_RUN_AS_NODE=1 and
CommonJS require (embedded Node v24.21.0). It exported AclSandbox,
workspaceWriteSid and tempWriteSid; the prototype has init, spawn,
dispose and tempDir. This confirms package availability and API names,
not behavior or production compatibility with the 0.2.3-alpha.2 testkit.

The ACL qualification now prefers that installed Desktop executable and
its actual ASAR package, using the checked-in Job Object supervisor and
a file-based CommonJS bootstrap. No extraction, package installation,
global environment change or Desktop modification. The ordinary Node
executable that runs the qualification test is passed separately for
restricted child canaries; do not use Electron for those children.
An explicit DSH_ACL_PACKAGE_ROOT still selects an ordinary package
directory. No fallback to a different package after a Desktop load
failure. All 20 original checks remain mandatory, and the report records
the actual loader, package version, entry hash and runtime.

Run only `npm run test:acl-isolation` from the updated checkout.
Earlier compiler provenance and FINAL unit results remain valid for
their tested revision. The revised loader and native isolation pilot
are not yet executed on Windows; no production replay authority granted.


## Native AclSandbox decision — 2026-12-02

Operator report dsh-acl-isolation.log: installed ASAR loader successfully
initialized actual @deepseek-ai/dsh-sandbox-windows-acl 0.2.2-rc.5,
Electron 44.7.0 / Node v24.21.0 / win32 x64. Entry SHA-256
3909ef42b8983a1a6f8ce01bda291fef0b1cf980382ab57b8bc01eebcd3e6cfd.
Native test failed (750.8889 ms total). Of 20 required checks, 15 passed,
two failed and three .NET stages were not executed. The combined
offline restore/build/test diagnostic is not a separate required check.

- Basic writes inside the disposable workspace and private temp work.
  External overwrite/create/delete and ungranted temp writes return EPERM.
- A nested Node process fails at spawnSync with EPERM; its inherited
  token has therefore not been qualified. No restore/build/test ran.
  The cause of spawn failure is not independently isolated.
- Post-grant hard-link and junction write attempts and child link creation
  return EPERM. The ordinary protected canary retained its original hash.
- In the separate pre-grant hard-link fixture, writing through the
  existing alias succeeds. The regular protected-canary hash in the
  final report refers to a DIFFERENT fixture and does not negate this
  failed isolation test. This is consistent with the documented partial
  guarantee. No real IPM files were involved.
- tempDir:null correctly permits workspace writes but denies the
  two tested external temporary directories.

**FINAL-03: NO-GO as the autonomous repair isolation backend.**
This does not reject DSH's normal usage. No retest of the unchanged ACL
pilot, no weakening of the boundary, no exception to the hard-link
criterion. FINAL-04 is now required under the approved architecture.

Added an independent read-only grant-tree preflight in
`qualification/experimental/grant-tree-preflight.ts`: rejects overlapping roots, linked files,
redirected directories and nonregular entries, and detects observed
metadata drift within bounded inventory. Three focused tests pass
under actual Linux Node 22.16.0 with real hard links and directory
symlinks; Git blob hashes match tested files. Windows junction path
and full latest-branch regression are not yet executed. The preflight
is not wired to a production sandbox and cannot prove race-free
grant issuance. Never treat a clean inventory as sufficient isolation.

### FINAL-04 next qualification requirements

Use existing Windows AppContainer facilities with a fresh identity,
no network capability, private staging/temp and private dependency
copies where grants are required; no ACL changes to IPM, installed
SDK or global package cache. Reuse the existing Job Object supervisor
and offline fixture. AppContainer ACEs apply to file objects too:
reject pre-existing hard links/reparse points before issuing grants
on host-owned quiescent trees; qualify atomicity of the grant boundary,
child-created links and traversal separately. Verify actual child
token/SID, permitted writes, denied external writes, nested launch,
real offline restore/build/test, cancellation and profile/grant cleanup.
No unrestricted fallback. If it is unsupported on the installed OS or
cannot execute the workload without widening permissions, stop with
diagnostics. AppContainer pilot implementation and native evidence
are still outstanding. FINAL-05, complete closure and acceptance
cache stay blocked. Do not alter the existing production sandbox.


## AppContainer pilot implementation — 2026-12-02

FINAL-04 native qualification harness committed, not yet run on Windows.
New command from the updated harness-dsh checkout:

    npm run test:appcontainer-isolation

The helper in tools/appcontainer-probe uses the installed .NET 10 SDK
with an empty offline package source; no external package added. It
uses Windows CreateAppContainerProfile, CreateProcessW with
PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, actual GetTokenInformation
and IsProcessInJob checks before ResumeThread. See Microsoft:
https://learn.microsoft.com/windows/win32/secauthz/implementing-an-appcontainer
https://learn.microsoft.com/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute

The test creates a fresh temporary fixture outside all user projects.
It copies the selected SDK, host, runtime and relevant targeting packs
and existing offline NuGet feed, bounded to 2 GiB and 20,000 source
entries. No hard links or junctions to the installed toolchain. Host
helper compilation and restricted CLI/NuGet home are private. Only the
private SDK/feed receive read/execute grants; the private workspace
and temp receive modify grants and low integrity labels. Neither the
installed SDK, user NuGet cache, IPM nor DSH installation is granted
new rights. No inherited handles on the initial AppContainer launch,
no ambient environment secrets passed to the restricted process, no
requested network capability. This is not a claim of exhaustive
network or registry confinement.

Native gate:
- Reject pre-existing hard links and junctions before profile creation,
  separately from the Node preflight.
- Actual suspended child AppContainer token/SID, zero capabilities and
  Job Object membership; actual private workspace/temp writes.
- Deny external overwrite/create/delete, child-created hard link,
  post-grant hard-link/junction traversal, and writes to SDK/feed copies.
  Host verifies protected bytes and absence of external new files.
- Real nested process, locked offline restore, build and xUnit test
  with TRX. The testhost itself checks the token, denies external
  writes, and launches a nested token-checking child.
- After a successful workload, launch a parent and descendant in the
  same private AppContainer profile, wait for the descendant marker,
  send the existing native job cancel marker and require exit 124,
  done=C (native helper proves zero active job processes), valid and
  distinct recorded PIDs and identical restricted tokens.
- Only after job settlement delete the exact per-pilot profile and
  record the deletion. Remove disposable files/grants. If cancellation,
  profile creation/deletion or process settlement is uncertain, retain
  the fixture and journal. Do not rerun or delete that fixture without
  investigation. No automatic unrestricted fallback.

Local verification in the execution environment: actual Linux Node
22.16.0 pre-grant tests 3/3 passed, SHA-matched source and test blobs;
the modified qualification-process.mjs also SHA-matched the branch,
passed node --check, and passed a non-Windows fail-closed check and a
real existing process-runner smoke test. The C# helper, Windows native
test, ACL grants, job cancellation and profile cleanup have NOT been
compiled or executed here (no Windows or .NET SDK). No latest-branch
full regression claim.

Success of this pilot is evidence for the exercised workload only,
not automatic authority for arbitrary build code. The pilot and
controller are separate from the production lifecycle; full replay
closure, final isolated adapter, transactional host integration and
final independent review remain required. Main is unchanged.


## Native AppContainer result, first run — 2026-12-02

dsh-appcontainer.log, actual SDK 10.0.400: helper compiled with zero
warnings/errors; copied 7,569 source entries and 1,087,929,855 bytes.
Native pre-grant hard-link and junction rejections both occurred before
profile creation. All ten direct boundary checks passed. Root and nested
process both reported AppContainer=true, identical SID, zero capabilities.
External overwrite/create/delete, SDK/feed writes, child-created hard link,
post-grant hard-link and junction writes all returned error 5.
The host protected-file checks passed; profile deletion succeeded and the
disposable tree was removed. This qualifies only the exercised boundary,
not general isolation. Overall test failed (27.764 s), controller exit 14:
offline restore exited 1, ConfigurationDefaults type initializer failed
with ArgumentNullException(path1). Build/test/testhost and cancellation
did not run.

The preceding minimal environment omitted PROGRAMFILES(X86), PROGRAMFILES,
PROGRAMDATA and ALLUSERSPROFILE. Upstream NuGet.CoreCLR uses the environment
variables directly, and its machine-wide settings path combines a Program
Files path with NuGet. ConfigurationDefaults initializes via that path.
References:
https://github.com/NuGet/NuGet.Client/blob/dev/src/NuGet.Core/NuGet.Common/PathUtil/NuGetEnvironment.cs
https://github.com/NuGet/NuGet.Client/blob/dev/src/NuGet.Core/NuGet.Configuration/Settings/ConfigurationDefaults.cs
This is a source-supported diagnosis, not a reproduced stack trace of the
exact installed assembly.

The retry binds these variables to private directories under private-temp,
adds private scratch and disables global tools PATH modification. It
creates and verifies those directories inside the actual AppContainer,
writes a bounded nuget-environment.json receipt and requires its values
on success. No additional grants, real system configuration or credentials
are exposed. Restore also disables build servers. Native cancellation can
now be exercised even if a subsequent workload fails with exit 14, provided
the actual boundary and nested token receipts and protected canaries pass.
Still no unrestricted fallback or publication authority. These changes
are committed but require Windows compilation/execution; no current native
PASS claim. Retry only npm run test:appcontainer-isolation. Do not retry
if cleanup is unconfirmed.
