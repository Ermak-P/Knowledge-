# FINAL qualification — approved architecture, not production authorization

DeepSeek approved the architecture and the order: SDK binlog API before
StructuredLogger, existing DSH AclSandbox before AppContainer, no Git
worktrees, no ACL changes to IPM, SHA-256, and no cross-run acceptance cache
until complete provenance is qualified.

## Implemented in this round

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
