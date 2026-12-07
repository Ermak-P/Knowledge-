# Harness architecture qualification — 2026-11-30

Baseline: main at ec06c7f776484fb02c96cb33fc3fb5744b2eb153 (previous TRX identity fix).
This branch is intentionally separate. Do not merge or call it Windows Desktop qualified based on
mocked checks, generated fixture code, or documentation alone.

## Evidence and upstream audit

| Area | Existing implementation inspected | Upstream mechanism | Decision |
|---|---|---|---|
| Orchestration | src/core/orchestration/lifecycle.ts, src/engineering.ts; host-owned frozen plan, exact criteria, per-role authority, fingerprinted results | DSH native Loader, agent loop, subagent provider and structured_output | Retain the lifecycle. Extend the existing native testkit fixture, not a second simulator. |
| RED/GREEN | src/core/testing/tdd.ts, src/reprolab/{red,green,regression}-verifier.ts; tests/integration/dotnet.test.ts | [dsh-reprolab](https://github.com/yuttfu/dsh-reprolab), [SWE-bench grading](https://github.com/SWE-bench/SWE-bench/blob/main/swebench/harness/grading.py) | Keep immutable test/command hashes, genuine failed tests, historical inventory and live GREEN. ReproLab documents control/candidate worktrees and replayable reports, but targets DSH 0.1.0-rc.6 and its isolation model differs from our current workspace contract. Do not import another plugin or duplicate worktrees automatically. |
| C# semantics | src/dotnet/compiler/compile-routing.ts, src/core/planning/planning-boundary.ts, src/core/testing/test-quality.ts | [Roslyn Compilation](https://learn.microsoft.com/en-us/dotnet/api/microsoft.codeanalysis.compilation) | Real compiler can establish entry point and access across compiled assemblies, unlike regex. Qualification/SdkProbe tests legal/illegal Main, public/internal API and exact friend assembly against SDK Roslyn. This is not a full IPM project semantic model. |
| MSBuild | projectConventionFacts in src/core/recovery/agent-progress.ts extracts literal hints; dotnet.ts runs real build/test | [MSBuild evaluation without target execution](https://learn.microsoft.com/en-us/visualstudio/msbuild/evaluate-items-and-properties) | Qualification evaluates actual fixture TargetFramework and Compile items using installed SDK. A future production adapter must evaluate actual configuration/TFM/imports in the same sandbox; literal facts remain hints. |
| Test identity | src/dotnet/index.ts summarizeTrx, src/reprolab/red-verifier.ts resolveRedSelectors, src/core/testing/tdd.ts frozen inventories | [VSTest object model and TranslationLayer](https://github.com/microsoft/vstest/blob/main/docs/Overview.md), [TestCase implementation](https://github.com/microsoft/vstest/blob/main/src/Microsoft.TestPlatform.ObjectModel/TestCase.cs) | SDK probe uses actual TestCase object model for default ID vs display text. TranslationLayer exposes DiscoverTests/RunTests, events, completion and cancellation; not yet proven with real adapter calls here. No assumption that GUIDs are stable across adapters/frameworks/runs. Retain current strict TRX identity until an A/B run proves replacement. |
| Progress | src/core/recovery/agent-progress.ts text budget, role maxTokens, one bounded reactivation | [OpenHands StuckDetector](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/conversation/stuck_detector.py) and [tests](https://github.com/OpenHands/software-agent-sdk/blob/main/tests/cross/test_stuck_detector.py) | Extend the existing watchdog with consecutive same action/result failure (3) and identical read observations (4). Changed observations and successful mutations reset. No new model call on successful runs. No third-party source copied. |
| Evidence | Existing dsh-evidence and stalegreen guard trusted acceptance; runCheck cleaned temporary TRX | ReproLab replayable evidence/report | Optional external private checkEvidenceDirectory, bounded raw TRX and bounded stdout/stderr, SHA-256 manifest, linked RED selector contract. Replay is diagnostic only. Do not use it to bypass fresh checks. |

No mandatory dependencies were added. SDK probe references local SDK assemblies, not new NuGet
packages. Testkit dependencies and offline NuGet fixture packages were already declared/retained.
The current container cannot run dotnet or fetch GitHub directly; actual SDK/native qualification
remains an explicit blocker. The two new unit tests were run with Node 22.16 on a real filesystem,
using copies whose Git blob hashes were checked against branch contents. The production package
requires Node 24.22.3 or >=26.13.1; this is not a claim of full supported-runtime qualification.

## Simplified authority contract

- Planning owns requirements, approved exact paths, deterministic criterion IDs and semantic review IDs.
  Its proposed C# API is intent, not compiler evidence.
- Coding/Testing own assigned source changes, never acceptance evidence. Test expectation selectors
  describe intent, not discoveries. Only the runner owns execution identities and outcomes.
- Host owns evaluated checks, immutable hashes, classification and state transitions. It passes a
  task projection rather than replicating a writable plan/evidence contract across roles.
- Verification owns semantic-only verdicts and actually observed paths. Reviewing owns independent
  final semantic findings. Neither may synthesize build/test receipts.
- Native testkit is the real compatibility boundary for DSH schema/stream/guard/teardown behavior.
  The scripted adapter substitutes model responses only, not the loader, orchestration or SDK.

The existing frozen-contract design already implements much of this split; a second orchestrator
would increase complexity. The branch eliminates the redundant TRX directory enumeration when
retention is on. Removing C# regex hard gates or replacing the test runner before native proof
would weaken the current safeguards, so that deletion is explicitly deferred.

## Benchmark suite: required scenarios

| Scenario | Existing/new qualification case | Oracle |
|---|---|---|
| New Calculator | native-engineering greenfield multi-class Calculator | completed; verified RED, GREEN, semantic verification and review; unchanged frozen tests; raw RED/GREEN TRX |
| Existing method fix | native build/test repair and TDD RED GREEN and refactor | actual SDK results and unchanged historical test inventory |
| Multiple classes | greenfield Program + Engine | both assigned sources written and tested; no unapproved files |
| Parameterized + ordinary tests | greenfield theory + singleton fully qualified method selectors | all actual rows match, no synthetic discovery; exact final inventory |
| Invalid plan | greenfield first proposed invalid Main | read-only correction before scaffold; legal source; completed |
| Compiler diagnostics | greenfield with invalid scaffold Main | actual CS5001/CS0028, exact scoped repair, successful rebuild |
| Existing failed baseline | existing RED recovery | actual failed baseline reproduced; no rewrite of tests; real GREEN |
| Agent cycle | repeated tool errors + agent-cycle.test.ts | actual native recovery; bounded retry, changed results do not stop useful work |
| Cancellation | dotnet-acceptance.test.ts + verification cancellation | actual testhost PID exits; no stale acceptance; child cleanup |
| Scope violation | out-of-scope write, native guard tests | unauthorized path not created; tool result denied; authorized work still succeeds |

These scenarios are checked in, not yet reported as passing. Native testkit uses scripted adapter,
not a real LLM, and includes actual DSH Loader, guard and subagent lifecycles. The offline SDK
fixture currently uses xUnit. MSTest/NUnit adapter equivalence, Windows Desktop session integration
and installed Roslyn MCP compatibility are not yet proven.

## Run

From a complete branch checkout with supported Node, .NET 10, existing installed DSH dev/testkit
packages and checked-in NuGet fixture feed:

    npm run test:qualification

No install or registry access is performed by the runner. It executes unit, native (with required SDK
cases enabled), SDK acceptance, MSBuild evaluation and SDK probe. It writes TAP logs, timings,
exact Git revision, dirty flag and qualification.json in a private OS temp directory. A missing
required check, unexpected skip, nonzero exit or dirty source checkout prevents qualified status.
The optional real Knowledge MCP scenario is allowed to skip only when DSH_KNOWLEDGE_PYTHON is absent;
Windows-only checks may skip on non-Windows, which cannot qualify Windows. This is native testkit
qualification, not proof of the installed Desktop application or production IPM. Do not commit logs.

To retain private check evidence for Desktop troubleshooting, configure an existing absolute
checkEvidenceDirectory outside the workspace in the engineering plugin config. It is off by default.
Each run creates its own directory, caps payload at 64 MiB and 128 checks, keeps raw TRX and bounded
shell diagnostics and RED contracts where available. Manifests/checksums are diagnostic not
tamper-proof attestation. Raw logs/TRX may contain proprietary names, output and secrets: inspect
locally, redact before sharing, and delete old run folders yourself. No upload, environment dump,
or automatic reading of prior evidence. Canceled/incomplete/failed-cleanup runs must not be
treated as trusted RED. Replay a retained settled failed run:

    npm run replay:red -- "C:\\path\\to\\red-contract-0001.json"

The command checks raw-file sizes and SHA-256, parses actual TRX and replays current selector
logic. It does not start dotnet or an agent or certify a current workspace.

## Migration gate (not yet fulfilled)

1. Run the required native suite on Windows and record exact SDK, adapter, DSH testkit and Desktop
   versions. Fix every regression in this branch, not main. Obtain original TRX from actual MSTest,
   NUnit and xUnit fixtures (use existing trusted offline packages, not speculative downloads).
2. Extend SDK probe to actual project evaluation and real TranslationLayer discovery and execution.
   Verify adapter identity across parameterized, duplicate-display, multi-target and skipped cases,
   genuine red/green, process timeout, cancellation and stale workspace. Compare A/B against
   frozen current TRX parser using the same raw executions; reject missing evidence in either arm.
3. Use Roslyn symbol facts / evaluated MSBuild only if they can be collected under the existing
   runtime scope with no uncontrolled project execution. Compare them against current lexical
   findings on known problematic C# and actual compiler outcomes. Prefer the installed SDK or
   audited Roslyn MCP, with no new mandatory network dependency.
4. Only after semantic/native parity remove the redundant lexical routing gates they replace.
   Keep all test/command hashes, lock, scoped permissions, fresh fingerprints and fail-closed
   uncertainty. No architecture replacement based solely on passing mock tests.
5. Measure three paired runs per representative fixture on the same Windows/SDK/DSH/model
   environment; capture wall time, process invocations, fingerprint counts/time, token usage,
   recovery count, peak memory and exact success classification. Require zero false green and
   zero weakened tests. Set speed goals from measured baseline, not speculative claims.

## Main integration status

At user direction, the qualification work is integrated in main as development code, not as a qualified production release. The Windows Desktop/native qualification gate remains unfulfilled. Strict live TRX execution now requires source path, method and adapter identity; this distinguishes separate binary output paths but is not proof of exhaustive multi-TFM execution when output paths coincide. The native DSH schema validator is preferred when its public export resolves; the local fallback is retained until target-version parity is established. See OPEN-QUESTIONS.md for outstanding qualification gates.
