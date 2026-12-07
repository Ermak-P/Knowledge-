# Self-Healing Harness — Codex handoff

Branch: `codex/dsh-systematic-tdd`. Implementation base: `cf38e1ae116d6b7feed7163fe3f5d9668afa3ff3`. Source/test snapshot: `bc6245f86cf9472af5b7db9ed72dba4277a9ef87`.

## Windows follow-up on the same branch

- The source lockfile pins the original XState 5.33.4 tarball. Registry SHA-512, archive SHA-256, and license are recorded in the dependency audit. The real-library suite runs with the normal npm regression suite. Both development and production-only installation succeeded in clean clones with empty npm caches and an unreachable registry on Node 24.23.0.
- The Host uses the pure coordinator for GREEN ownership, corrective reservations, verification, and acceptance of the exact replacement contract. Role activations and native checks share a remaining wall-time budget during recovery. The existing bounded fingerprint retry reserves transient budget first. Same-session planning continuations preserve budget counters, while durable DSH session restart remains a separate gate. Provider usage is measured after activation and unknown usage remains visible.
- The publication intent now binds the workspace and exact bytes to the existing repair phase chain before native replacement. Startup detects matched interrupted intents. Store settlement requires the original proof, a matching phase chain, the workspace lock, independently established authority, receipt invalidation, and a fresh verification. The persisted result records settlement only and cannot resume a live frozen contract. Production startup keeps blocking pending transactions until a qualified recovery adapter supplies that authority.
- Standard NUnit fixtures now restore from a checked-in NuGet closure and an exact lockfile in a disposable cache. `-NUnitCache` is only needed for explicitly supplied optional local packages. The xUnit, NUnit and AppContainer fixtures exercise native SDK, TRX and process supervision in their respective fixture environments.

Production isolation, the Host adapter for executable RED capture and frozen-test repair, and automatic startup settlement still require qualification. `STATE.json` remains the gating record. Production source observations retain `replayEligible:false`.

Observed on Windows x64 with Node 24.23.0 and .NET SDK 10.0.404:

| Check | Observed result |
| --- | --- |
| `npm test`, `test:recovery`, `test:recovery-fsm` | 410, 13 and 6 passed respectively. |
| `test:systematic-native`, xUnit and locked NUnit publication runs | 8 passed in each run, including six scenarios per framework. The NUnit run used native atomic replacement on the disposable fixture workspace. |
| `test:native` with `DSH_DOTNET_ACCEPTANCE=1` | 25 passed. Optional Knowledge MCP and the standalone local-model case were skipped in that invocation. |
| `test:acceptance` | SDK build, TRX, stale evidence rejection and live testhost cancellation passed in a Unicode workspace. The fixture uses the Host's 60 s fingerprint budget after a 5 s scan hit a real Git timeout under load. |
| Windows publication fault injection and driver | 9 passed across both suites. The publication coverage gate also passed. |
| `test:appcontainer-isolation` | The private-SDK pilot passed. Its result retained `qualified:false` and `productionReplay:false`. |
| Native Testing with local `qwen3.5:2b` | 3 passed including a real model call. The candidate stayed a proposal with only `structured_output` available. |
| Installed DSH 0.2.2-rc.5 headless with local Qwen | The plugin loaded. One model call reached `harness_run` and stopped in Planning because the default headless profile lacked the preset registry. Temporary overlays with the registry did not yield a completed task. Direct write and shell attempts were denied, and the requested file was absent. |

The current Windows account still receives an authorization error from Hyper-V. A provider-enforced hard token cap and a full model-driven frozen-test repair remain open. For local DSH deployment and reproduction, use the [Windows DSH procedures](../../docs/DSH_LOCAL_VALIDATION.md) with a disposable workspace and a configured native preset and model provider.

The sections below record the original handoff and its acceptance criteria.

## Delivered in this increment

- Host recovery policy and bounded corrective activations are connected to the real engineering/lifecycle path. Evidence-based progress, repeat/cycle detection, diagnostic retry, configurable recovery budgets and trace summary.
- Pure XState v5 coordinator definition and separate real-library qualification tests. **Not yet wired into production transitions; the actual XState package is not vendored.**
- Controlled frozen-test repair continuation seam: only the original in-process publication result may be consumed; qualified old and replacement RED checkpoints, unchanged command and test identities, independent staged evidence, receipt invalidation and a fresh live GREEN are required. The lifecycle continues the existing task, not a new Coding attempt.
- Recovery confirmation for already-replaced files, requiring independently authorized intent, matching bytes and workspace, fresh verification; does not replay replacement or overwrite user edits. Not yet connected to automatic startup settlement.
- Tests of the continuation path using the real controlled-repair protocol with synthetic trusted adapters, including forged receipt, inventory drift and fresh-GREEN rejection.

## Qualification status (do not change to PASS without evidence)

101 scenario/test functions passed in a JS isolate using source from the branch and injected test doubles: 61 lifecycle scenarios, 9 recovery policy tests, 15 systematic TDD tests, 16 run-failure tests. This is not an npm run, native DSH run or Windows qualification. The real XState coordinator and disk-publication suites were not executed. Earlier isolated loader omitted a schema export; corrected loader passed all 61 lifecycle scenarios.

The environment could not obtain npm registry tarballs (DNS/network denied), had Node 22 rather than the required target Node 24/26, and no .NET SDK/Windows. Do not claim production recovery, sandbox isolation, durable session recovery or offline install qualified. Keep `qualification/final/STATE.json` gates and `replayEligible:false` for observed-only checkpoints. See existing CONTINUATION.md.

## Codex: implement and qualify remaining work in this same branch

1. **P0-A XState dependency.** On a connected machine obtain genuine `xstate@5.33.4` via npm pack, verify registry integrity and license, place the exact tarball in vendor, update package.json/package-lock and dependency audit according to existing vendoring convention. No fake package, runtime shim, floating range or new state-machine dependency. Install with empty npm cache and network disabled on a clean checkout (all existing dependencies must also be available). Run `npm run test:recovery-fsm` against actual XState; inspect guards, pure transitions, graph exploration termination and negative paths. Run on supported Node 24/26.
2. **P0-B integration.** Wire the coordinator into the Host lifecycle using pure transitions, keep effects/journals in Host. Replace overlapping legacy loops incrementally, with parity tests; policy counters must not be reset by retry, role handoff, checkpoint or return to caller. Every repair and transient retry must reserve budget first; currently transient reservation exists but not all infrastructure retry paths use it. Verify restart/diagnosis/repair counters across role and stage changes. Check wall time for native commands as well as agent activations. Token accounting is measured after settlement; unknown usage is surfaced, not proven zero. Qualify provider-side hard caps separately. Preserve user abort semantics and external-change blocking. Check duplicate event delivery, partial progress, unchanged inputs and alternating failures. Do not use failure text alone as a proof of ownership.
3. **P0-C real frozen-test repair adapter.** Integrate `recoverFrozenTest` with existing controlled repair and checkpoint/publication infrastructure. Capture a truly executable RED checkpoint, not just observed source inventory. Seal compiler and runtime dependencies, SDK and offline NuGet closure; use private staging and SDK/feed, no Git worktrees, no global ACL relaxation. Map actual TRX identities into the live contract. Produce host-bound DefectProof from actual independent diagnosis and artifacts; Testing may propose a candidate but cannot write live frozen tests. Execute replay RED, requirement-specific negative control, staged GREEN, independent review, and atomic publication. Capture the replacement qualified RED checkpoint and bind its exact fingerprint/test patch to the in-process receipt. Fresh live GREEN must actually execute without using earlier cached results. Keep production port disabled until real isolation and replay gates pass. Cover runtime-generated files, links, path escapes and process-tree cancellation.
4. **Durability/publication.** Connect confirmation of already-replaced files to the existing phase/intent/receipt journal under the workspace lock; validate the original transaction and proof, settle journal only once. No automatic retry of an ambiguous replace or rollback over changed user files. Treat an already-written receipt as a durable observation, not as live authorization. Reconcile after crash, cancellation, conflicting file content or foreign journal. Do not introduce a second independent state journal.
5. **Native qualification.** Existing Windows isolation blocker (Hyper-V authorization denied) remains open. Use a permitted isolated environment with private SDK/feed and verify effective access/grant boundary, native cancellation, cleanup and evidence. Run full regression, NUnit/xUnit and representative real DSH tasks. Preserve fail-closed behavior where production recovery cannot be qualified.

## Configuration

Engineering config `recoveryLimits` supports:
```json
{"maxRepairAttemptsPerDefect":3,"maxAgentRestarts":2,"maxAdditionalDiagnoses":1,"maxTaskRecoveryAttempts":5,"maxRecoveryWallTimeMs":600000,"maxRecoveryTokens":50000,"maxTransientRetries":1}
```
Existing local safety caps remain; these values are shared upper bounds, not permission to expand scope or bypass validation.

## Acceptance commands

- `npm test`
- `npm run test:recovery`
- `npm run test:recovery-fsm` (after authentic XState vendoring)
- `npm run test:systematic-native` in the required native environment
- Existing publication fault-injection, offline-install and real DSH qualification scripts.

Report actual results separately from mocks, commit only verified changes to TDD, and leave explicit blockers rather than manufacturing a successful qualification.
