# Windows qualification, fourth run (2026-12-01)

Archive: DSH-Retest-20261201-205457.zip. ZIP integrity verified; 183/183
artifact hashes across 55 check manifests match. No raw logs or local paths
committed.

| Suite | Pass | Fail | Skip |
|---|---:|---:|---:|
| Regression | 336 | 0 | 0 |
| Systematic Native (including Roslyn) | 7 | 0 | 0 |
| Acceptance | 1 | 0 | 0 |
| DSH Native | 19 | 4 | 1 |

All five synthetic staged-repair scenarios pass. The native acceptance
test confirms successful cancellation (process state exited). Both new
TRX correlation regressions pass. The known xUnit RunInfo classification
blocker is resolved in this Windows run.

| Scenario | Baseline RED ms | Failed GREEN ms | Pre-RED compile ms | Repeated RED ms | Repeated GREEN ms |
|---|---:|---:|---:|---:|---:|
| Calculator | 5627 | 4176 | 4990 | 2917 | 5610 |
| Parser | 5676 | 4206 | 4919 | 2911 | 5561 |
| JSON | 5600 | 4196 | 5082 | 3043 | 5642 |
| Async | 5742 | 4280 | 5040 | 2956 | 5723 |
| Multi-class | 5684 | 4210 | 5061 | 2964 | 5905 |

Every scenario reports originalUntouched=true. These are native
prepare-only fixture results, not live publication or an end-to-end
speedup benchmark. Actual SDK 10.0.400/Roslyn 5.9.0.0 canary again passed.

## Remaining native suite failures

- Two completed TDD workflows fail the old child-count assertion (6 vs 5
  and 5 vs 4). The independent read-only Test Review adds one activation.
  Update expected counts without removing role cleanup assertions.
- Both greenfield calculator workflows reach Reviewing and correctly block
  because the scripted reviewer omits the two new project files.
  Update scripted reviewer to read both .csproj files, preserving the
  production changed-file inspection guard.

Changes confined to tests/native-engineering.test.ts, commit
d9d3a199fdb7f9ba8d1b7f4b8f43ce3a7ceae891. Native Windows revalidation pending.
Knowledge MCP remains skipped (not an SDK failure).

## Additional local evidence

The supplied source archive made offline installation possible:
npm ci --offline --ignore-scripts --no-audit --no-fund succeeded using
checked-in tarballs (319 packages). Linux Node 22.16.0 is below the supported
production Node range, with engine warnings. Nevertheless actual npm test
passed 330/336 with 6 platform skips and zero failures; actual systematic
TDD suite passed 33/33, and library suite 2/2. The locally patched native
fixture passed Node syntax checking. No local .NET SDK, so no actual
Windows/DSH SDK rerun of the four corrected fixtures is claimed.

Next targeted Windows run: npm run test:native with
DSH_DOTNET_ACCEPTANCE=1 and a new DSH_QUALIFICATION_EVIDENCE directory.
No need to repeat the passing analyzer, regression, replay or acceptance
suites for this fixture-only change.

Production integration gaps remain as documented in
SYSTEMATIC-TDD-IMPLEMENTATION.md: complete arbitrary MSBuild closure,
live controlled repair/publication, semantic fact integration and full
provenance caching, optional mutation/property tools, NUnit-first native
qualification and independent review. No merge to main.
