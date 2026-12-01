# Windows qualification, third run (2026-12-01)

Input archive: DSH-Retest-20261201-204204.zip. ZIP integrity and all 50
listed artifact hashes verified. No personal paths or raw logs committed.

| Suite | Pass | Fail | Skip |
|---|---:|---:|---:|
| Full regression | 334 | 0 | 0 |
| Library | 2 | 0 | 0 |
| Systematic Native (including Roslyn canary) | 1 | 6 | 0 |
| DSH Native | 18 | 5 | 1 |
| Acceptance | 0 | 1 | 0 |

The 6 systematic failures are five scenarios plus their parent.
Roslyn canary passed again. Six previously skipped SDK scenarios
were enabled in DSH Native; one Knowledge MCP test remains skipped.
Acceptance passed its initial successful-test/provenance checks and
stopped at the intended failing test, before later checks.

## Confirmed false infrastructure classification

All eight failed TRX reports have clean infrastructure counters,
genuine failed test rows with diagnostics, and xUnit adapter URI
executor://xunit/VsTestRunner3/netcore/. All 22 Error RunInfo messages
exactly correspond to failed display names within their own report.
The other three TRX reports have passing rows and no RunInfo errors.

Example (anonymized): [xUnit.net 00:00:00.12] Fixture.Tests.Case [FAIL].
The xUnit log notification and executed failed test row are distinct
representations of the same failure, not two independent failures.
The old parser rejected any Error RunInfo before inspecting rows.

## Corrective change

Validate all existing counters, identity, summary and result rows
first. Permit only the observed adapter's exact failure notification
format when it correlates one-to-one with an actual failed row with
diagnostic text, complete run counters, no skips, and Failed summary.
Unknown adapters, unexpected messages, duplicate or ambiguous names,
missing infrastructure counters, nonzero infrastructure counters, and
other fatal RunInfo outcomes still reject. XML entities are decoded
once only for correlation; the original strict XML parser and identity
values are preserved. Process outcome checks and evaluated assembly
provenance still apply after TRX parsing.

Added positive and negative regressions. The first new test executed
as isolated JavaScript using the checked-in parser functions and injected
assertions: 17 checks passed. The new XML integration test is not yet
executed; this environment lacks fast-xml-parser and .NET/DSH runtime.
Python inspection of all eleven actual TRX reports confirmed the exact
notification correspondence, not a native rerun of the patched Harness.
The fix is pending native Windows revalidation.

## Next run

Use current branch and existing offline dependencies. Set
DSH_QUALIFICATION_EVIDENCE to a newly created external report directory
and DSH_DOTNET_ACCEPTANCE=1. Run npm test, npm run test:systematic-native,
npm run test:acceptance, npm run test:native. Stop subsequent native runs
if process cleanup is unconfirmed. No need to repeat analyzer inventory
or separate library checks unless changes affect those areas.

This removes a known blocker; later native replay/publication and
production integration acceptance are not established. See
SYSTEMATIC-TDD-IMPLEMENTATION.md for remaining implementation gaps.
