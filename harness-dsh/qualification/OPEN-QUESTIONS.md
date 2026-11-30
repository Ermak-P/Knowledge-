# Qualification decisions and open questions

The requested implementation is in main. This is not a declaration of Windows Desktop qualification.
Previous main: ec06c7f776484fb02c96cb33fc3fb5744b2eb153.
Qualification baseline: c5eb5dec47d9fb2d66982d54dad78bd6df2d9d9b.

| Work item | Status / next evidence |
|---|---|
| ARCH-01 | Native scripted suite exists; run supported Node, SDK, target DSH runtime, then installed Desktop. |
| ARCH-02 | Native public schema validator selected when exported; retain local compatibility fallback; prove actual 0.2.3-alpha.2 and Desktop exports. |
| ARCH-03 | Strict TRX identity now preserves binary source path, method, adapter and display. Compare against TranslationLayer/MTP on MSTest/NUnit/xUnit; do not assume GUID stability. |
| ARCH-04 | Current supervisor and scratch isolation retained. Demonstrate process-tree cleanup under native DSH, non-system drives, restricted tokens, timeouts and failure paths before replacing. |
| ARCH-05 | Added assembly/TFM-output/adapter substitution, duplicate identities, skipped and aborted results. Full native false-GREEN, multi-target and adversarial qualification still required. |
| ARCH-06 | SDK Roslyn probe present. Evaluate actual enterprise compilations and existing Roslyn MCP before replacing lexical gates. |
| ARCH-07 | Evaluated fixture properties/items in qualification runner. Integrate project facts only after same-policy evaluation, multi-TFM and freshness qualification. |
| ARCH-08 | Compare compact ILogger.ErrorRaised against opt-in binlog on real compiler failures; retain text fallback until parity. |
| ARCH-09 | Existing dsh-evidence, dsh-verification, stalegreen integrations retained. ReproLab concepts used; verify exact upstream versions, source/license, isolation and recovery before further adoption. |
| ARCH-10 | Repeated settled action/observation watchdog added. Measure avoided calls; do not remove independent review or execution guard. |
| ARCH-11/12 | Existing fingerprint strategy/scale benchmark supports 38,000 files. Measure current baseline, then change only with dirty/untracked/deletion/rename/ACL and concurrency parity. |
| ARCH-13/14 | Remove only proven replaced code. Preserve scratch space, supervisor, freeze, CompletionGate, lock, reviewer and recovery. No blind removals. |

## Mandatory E1–E10 gates

E1: real adapter identity comparison; E2: duplicate names and skipped cases; E3: entire Windows process tree cleanup;
E4: assembly/TFM replacement; E5: evidence/criterion/producer tampering; E6: stale workspace and changes during review;
E7: competing workspace owners; E8: unauthorized writes; E9: cleanup failure; E10: installed Desktop.
Existing testkit tests plus new deterministic identity tests are not proof that all E1–E10 passed.
A mandatory skip or missing environment is unverified, never a pass.

## Open technical decisions (no user decision required to continue safe work)

1. Does the installed Desktop export the same native schema validator and win32-process primitives as published upstream?
2. Which test adapters and versions are available in the approved offline feeds? Are TFM-specific result sources reliable when output paths are customized? Test each target explicitly in qualification.
3. Is SDK-only Roslyn enough on real IPM legacy/multi-target projects, or is existing Roslyn MCP the cheaper reliable integration?
4. Which structured MSBuild logger can collect exact error positions without a full binlog or extra mandatory packages?
5. Does native process settlement meet current supervisor's cleanup proof on all supported Windows configurations?
6. What is measured 38k-file latency on the target Windows filesystem, and which remaining fingerprint work is safely avoidable?
7. Which optional handoff views are used by the user? Preserve until removal is justified; they are not security controls.
8. Are diagnostic logs suitable for sharing? They may contain proprietary material; local retention is opt-in. Never use replay as acceptance.

Do not claim these resolved without execution evidence. Native DSH and .NET SDK not available in the current execution environment (Node 22.16, no direct GitHub network from container). Use supported Node and installed offline prerequisites for actual qualification.

## Evidence recorded during main integration (2026-11-30)

- The checked-in DSH 0.2.3-alpha.2 tarballs export `assertSupportedJsonSchema` and `validateJsonSchemaValue`, and the Windows package exports `spawnCurrentTokenJobProcess`, `pollProcessExit`, `isJobEmpty`, `terminateJob`, `closeHandleChecked` and `probeCurrentTokenJobSupport`. This is archive inspection, not proof of installed Desktop behavior. The qualification runner now runs the installed upstream API probe.
- The committed offline NuGet feed includes xUnit 2.9.3, xunit.runner.visualstudio 3.1.4 and Microsoft.NET.Test.Sdk 17.14.1; MSTest and NUnit adapter qualification is still blocked by absent offline packages.
- Strict TRX provenance now includes source, storage, adapter, method and display identity. Missing or ambiguous identities, partial summaries and inconsistent counters cannot satisfy the strict result gate. Deterministic parser/identity checks were exercised in isolation; real VSTest/MTP adapter and multi-TFM parity remain unverified.
- A real Linux Git repository with 38,000 tracked files and 1,468 relevant test/control paths gave median full enumeration 239.04 ms versus targeted enumeration 86.92 ms over five trials; sets matched, including deleted/untracked paths. This was an isolated pathspec experiment, not a full fingerprint or Windows measurement. Main includes a targeted inventory implementation, conservative full-inventory fallbacks (including nonconventional test-project directories), a parity regression and `scripts/benchmark-test-inventory.mjs`. Re-run on the actual repository and supported Windows/Node before making a performance claim.
- Main includes the compact SDK ILogger and official binary-log replay experiment, with evaluated MSBuild properties. It is now invoked by qualification; not executed here. The greenfield fixture disables locked restore only for newly created fixture projects. A real xUnit duplicate-display/skip acceptance case was added; not executed here.
- The integrated testkit suite is a development gate, not installed Desktop qualification. No production logger/supervisor/Roslyn or VSTest replacement is enabled without measured parity. No mandatory dependency was added.

Run from harness-dsh with supported Node and installed offline prerequisites: `npm run test:qualification`. For inventory parity on a representative worktree: `node --experimental-strip-types scripts/benchmark-test-inventory.mjs <workspace> 5`. For the complete fingerprint-scale benchmark see `npm run benchmark:fingerprint:scale`.


## Offline qualification commands and remaining decision gates

Run the following from the complete `harness-dsh` checkout with already installed supported Node and SDK packages. Commands only use local packages or disposable fixture builds; they do not enable a production runner replacement.

| Command | Evidence produced |
|---|---|
| `npm run test:qualification` | Unit, actual upstream library, native testkit, SDK acceptance, SDK/Roslyn and structured MSBuild probes, Git commit and clean-tree check. Optional TranslationLayer manifest is consumed when supplied. |
| `npm run probe:upstream` | Installed public schema validator and version/Windows export inventory (export presence alone is not E3). |
| `npm run probe:msbuild` | Official SDK evaluated properties/items, actual CS5001/CS0028 from compact ILogger and same-build binlog replay. |
| `npm run probe:vstest -- C:\\Temp\\vstest-fixtures.json` | Real TranslationLayer discovery and execution callbacks versus TRX from the same execution; supplied RED/GREEN groups compare source sets and frozen identities. |
| `npm run benchmark:qualification` | Existing full fingerprint benchmark on a disposable 38,000-file repository, five iterations, clean and dirty states. |

### E1 fixture manifest

Use **only trusted, disposable test fixtures** already built with approved offline MSTest/NUnit/xUnit packages. Do not point the diagnostic probe at arbitrary production assemblies. It launches tests, not merely metadata inspection. Example schema (replace all paths and counts with actual fixture values):

```json
{
  "consolePath": "C:\\SDK\\vstest.console.dll",
  "cases": [
    {
      "fixture": "xunit-two-assemblies",
      "adapter": "xunit",
      "tfm": "net10.0",
      "scenario": "red",
      "sources": ["C:\\Temp\\FixtureA\\bin\\Debug\\net10.0\\A.dll", "C:\\Temp\\FixtureB\\bin\\Debug\\net10.0\\B.dll"],
      "extensions": ["C:\\Temp\\FixtureA\\bin\\Debug\\net10.0\\xunit.runner.visualstudio.testadapter.dll"],
      "expected": {"passed": 4, "failed": 1, "skipped": 0}
    }
  ]
}
```

A complete matrix must supply independently known counts for ordinary, parameterized, duplicate-display, multi-assembly and skipped scenarios for all three adapters and at least two TFMs where supported. For a RED/GREEN pair, use the same fixture id, adapter, TFM and binary paths; the disposable tests may use the child-process variable `DSH_QUALIFICATION_CASE` to produce the controlled red/green result without changing identity. Include a separate skipped case. Optional `framework` is the actual VSTest framework string; do not infer it from a TFM label. Set `DSH_QUALIFICATION_MATRIX_CONFIG` to an absolute manifest path to include this experiment in the testkit qualification. The probe reports same-run parity, inventories, ID collisions, elapsed time and supplied coverage. It does **not** certify exhaustive fixture coverage, MTP parity, cancellation or process ownership; those remain E1/E3 gates. Any mismatch must be investigated, not normalized away by guessing.

### Outstanding gates (no production release qualification)

| Gate | Current evidence and remaining work |
|---|---|
| E1 | Comparison implementation added; build/run requires SDK and actual adapter fixtures, MTP comparison still open. |
| E2 | Strict synthetic skip/duplicate checks and native xUnit fixture in main; actual adapter execution outstanding. |
| E3 | Existing job cleanup implementation/tests retained; prove child-process settlement on target Windows under DSH modes and non-system drives. |
| E4 | Deterministic identity substitution and partial/empty-report tests; actual multi-TFM/assembly matrix still required. |
| E5 | Existing evidence/criterion/producer regressions plus actual upstream library suite now mandatory; run the suite. |
| E6 | Existing freshness/review gate regressions; validate actual DSH runtime and Windows filesystem. |
| E7 | Existing workspace-lock tests; native concurrent-session qualification outstanding. |
| E8 | Existing authorization/sandbox preflight tests; prove native workspace policies. |
| E9 | Existing job cleanup-failure and recovery tests; prove installed Windows behavior. |
| E10 | Installed Desktop acceptance outstanding. |

The full SDK probe builds in a temporary directory, not in the checked-out source tree. No new required npm/NuGet package was introduced. This environment ran isolated JavaScript TRX regressions and script syntax checks, not the C# probes or full native suite. ARCH-04/06/09/10/11/13/14 remain gated on measured equivalence; do not delete supervisor, freshness protections, CompletionGate, independent Reviewing, scratch isolation or workspace lock on the basis of API availability alone. Keep this register current when the actual Windows measurements and fixture evidence are available.


## REV-01–REV-09 follow-up: implementation in main

Baseline reviewed: 80b28e929cd702a3ae8ddca55f113f4b9145ebb7.

| Review | Implementation | Remaining qualification |
|---|---|---|
| REV-01 / REV-02 | For a settled genuine pass/fail, evaluate the actual test project with the installed SDK, under the same native DSH session policy and owned Windows job. Resolve every declared inner TFM and its TargetPath, reject missing, foreign, ambiguous or shared outputs, and require executed rows per evaluated framework. | Real multi-TFM/adapter parity; nonstandard output configuration, MTP and classic framework projects. Post-run evaluation establishes configured project facts, not an attestation of arbitrary custom MSBuild target execution. |
| REV-03 | Freeze evaluated Compile, EmbeddedResource, AdditionalFiles and AnalyzerConfigFiles along with the prior test/control inventory; retain the exact evaluated input/target contract between RED and GREEN; reject Coding overlap, including Windows path aliases. | Real enterprise linked-file acceptance, generated sources, imported/dynamic targets, test helper project references and linked Content/None copy items. The latter can include package assets; don't silently trust arbitrary outside-workspace files or claim a full dependency closure. |
| REV-04 | Reject a Passed run summary that contradicts Failed rows; genuine skipped rows still classify unverified. | Actual adapter TRX summary conventions. |
| REV-05 | Resolve actual binary paths via native realpath; reject duplicate canonical identity and contradictory storage/codeBase; add evaluated framework to identity. | Windows ordinary-case, case-sensitive directories, hardlink/junction/custom-output cases. |
| REV-06 | Full qualification returns 2 if the testkit succeeds but E1–E10 remain unverified; 0 only for explicit --testkit-only with all applicable stages passing. | Independent actual E1–E10 evidence is still mandatory; no production-qualified status is produced by this runner. |
| REV-07 | VSTest diagnostic probe checks actual compiled TargetFrameworkAttribute via SDK PEReader and actual executor URI/source callbacks, checks discovery completeness, and reports adapter-issued ID stability separately from normalized identities. | Compile and execute the C# probe with real MSTest/NUnit/xUnit; exact adapter version/URI and platform-specific TFMs need qualification. |
| REV-08 | Bounded stage/overall time budgets, same checked-in native Windows Job Object supervisor for local qualification commands, no new process after unconfirmed cleanup; probe timeout propagated to parent. | Run Windows supervisor/testkit under nested jobs; non-Windows timeout only confirms direct child outcome, not the entire process tree. |
| REV-09 | Collect independent failed and blocked stages in one report; only skip dependent stages or stop execution when prior process cleanup is unconfirmed. | Native run with multiple independent failures. |

The SDK evaluation runs only for real test pass/failure, not for build/compile failure, skipped, cancelled or incomplete runs. Successful run-local check reuse retains the previously verified facts. Single-target checks normally incur one additional SDK evaluation; multi-target checks may require one outer plus one per inner target. Measure the actual Windows overhead before optimizing it. No extra LLM calls and no new mandatory packages.

Diagnostic retention now includes bounded checksum-verified test-project.json with canonical source aliases; replay uses recorded facts for diagnosis only. The new host-private inventory is not serialized into LLM check output or upstream acceptance receipt payload. The existing actual SDK acceptance scenario now asserts evaluated TFM and linked Compile source coverage.

Validation in this environment: 18 isolated scenario groups (TRX and fixed Windows command arguments: 4; TDD controller with filesystem doubles: 5; runCheck with native-shell/filesystem doubles: 4; qualification runner with subprocess doubles: 5). Two local Node subprocess/verdict tests passed on Linux Node 22.16 using the exact qualification-process.mjs Git blob. C# probes, actual MSBuild project evaluation, full supported-Node npm test, native DSH and Windows Desktop were not executed here. The real multi-target runner is not yet qualified. Re-evaluate the implementation after actual Windows evidence; do not treat these isolated results as full release approval.

Commands:

- `npm run test:qualification` — full gate; currently returns 2 even if all development stages pass because architecture evidence is not certified.
- `npm run test:qualification -- --testkit-only` — development testkit gate; zero only when all required stages pass.
- `npm run test:acceptance` — actual SDK/DSH test acceptance, including linked source and target identity.

Remaining decisions: exact real fixture outputs and external/generated test input closure; MSBuild evaluation performance and caching under unchanged actual build configuration; legacy/multi-target, MTP and all adapter compatibility; Windows process-tree settlement; Roslyn integration and removal of replaced infrastructure only after parity. These are technical blockers, not requests for user decisions.
