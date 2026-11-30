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
