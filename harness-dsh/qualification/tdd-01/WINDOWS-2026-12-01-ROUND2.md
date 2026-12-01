# Windows qualification, second run (2026-12-01)

Archive: DSH-Qualification-20261201-200952.zip. ZIP integrity checked;
all 515 analyzer evidence manifest entries match their SHA-256. No raw
local paths, logs, or source archive copied into Git.

## Native observations

| Suite | Pass | Fail | Skip |
|---|---:|---:|---:|
| Systematic TDD | 26 | 7 | 0 |
| Full regression | 321 | 13 | 0 |
| Roslyn Native | 1 | 0 | 0 |
| Systematic Native | 1 | 6 | 0 |
| DSH Native | 17 | 0 | 7 |
| Library | 1 | 1 | 0 |
| Acceptance | 0 | 1 | 0 |

Suites overlap; systematic native includes a failed parent test and five
failed child scenarios. DSH Native skipped six SDK scenarios because
DSH_DOTNET_ACCEPTANCE was not set, plus one Knowledge MCP case.
The actual .NET 10.0.400 compiler reports Roslyn assembly version 5.9.0.0;
the SemanticFacts native canary observed seven bound calls in 6651.7 ms
(including restore/build). No claim of production integration.

## TDD-01

25 pairs: 11 rule-detected, 11 gaps under tested configuration, 1 valid
control observed, 2 unverified (MSTest NU1101). NUnit 5.0.0 and
NUnit.Analyzers 4.15.0 both canaries detected; xunit 2.9.3 with analyzer
1.18.0 all three detected; FluentAssertions 6.12.2 and analyzer 0.34.1
canary detected; five compiler cases detected. The FA analyzer did not
distinguish eleven requirement-dependent defects. Actual package nuspec
declares Apache-2.0 for FluentAssertions 6.12.2, MIT for analyzer 0.34.1.
MSTest is deferred for the user's NUnit-first project, not universally
qualified. No need to rerun the identical analyzer matrix in the next round.

## Fixes committed in this round (pending Windows revalidation)

- Schema-count fixture updated from five to six.
- Canonicalize checkpoint parent before creating/checking leaf to handle
  Windows short path aliases, without accepting a symlink leaf.
- Canonicalize project root in evaluatedTestProject; test fixture root
  normalized. Explicit PowerShell UTF-8 output encoding added for the
  suspected Unicode transport issue.
- Old RED/GREEN fixtures now supply explicit codingFiles scopes.
- Library mock simulates the Windows job armed/done markers.
- Preserve RunInfo reason in TRX rejection; do not weaken RED validation.
- Native acceptance and systematic native suites retain raw synthetic TRX
  and shell outputs when DSH_QUALIFICATION_EVIDENCE is supplied.

Five native replay cases stopped at initial RED, before checkpoint replay
or publication. Their console output shows a failed assertion and one
passing test, but the parser rejected RunInfo. Raw TRX was not included in
the supplied archive; cannot decide whether RunInfo is adapter assertion
logging or an actual infrastructure fault. No inference that a failed
assertion authorizes disregarding RunInfo. Repeat with retained TRX.

No new native test execution performed here; these commits are unverified
on Windows. The remaining implementation work documented in
SYSTEMATIC-TDD-IMPLEMENTATION.md is not closed.
