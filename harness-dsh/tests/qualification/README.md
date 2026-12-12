# Development qualification and remaining gates

This file is the current qualification checklist, not a claim of acceptance. Check CI and live qualification evidence against the exact revision under test.

## Open requirements retained from earlier evidence

- Actual supported DSH Desktop and OpenCode runtime: real Calculator and Orders on Qwen3.8/Qwen4, then read-only/controlled IPM. Verify exact RED/GREEN inventories, requirements, recovery, cancellation, offline deployment and both handoff views. No live LLM qualification claim.
- Supported Node/SDK, real upstream schema exports, Windows PS 5.1 and NTFS; native provider faults, process cleanup, timeouts, non-system drives and restricted tokens. Compare TRX identity/adapter/TFM and MTP/TranslationLayer on actual NUnit, xUnit, MSTest fixtures as applicable. Reject false GREEN, skipped/aborted/duplicate tests and substituted outputs.
- Verify the task-local Testing restart on actual DSH/OpenCode and IPM: grounded GREEN diagnosis, exact scoped rollback, conflict/cancellation handling, replacement RED, preserved test inventory, fresh GREEN and final review. No historical environment reconstruction or staged publication is required.
- Compare SDK Roslyn/MSBuild evaluated graph, compiler provenance and structured logger against actual enterprise projects, including legacy/multi-TFM/generated and external input closure; use existing Roslyn MCP only after parity and offline dependency review. Do not replace safety guards on fixture-only evidence.
- Fingerprint target >=5x is unproven (historical warm median 1.13–1.45x); measure actual 38k-file IPM, dirty/untracked/deleted/renamed/ACL paths and concurrency. Context reduction target >=30% logical input tokens unmeasured; use paired tasks and full usage/cache accounting. Monitor semantic no-progress and stable failure causes, not just exact duplicate drafts.
- Full coverage/qualification drivers, exact source/commit/package binding, offline vendor integrity, Windows cancellation and safe scoped restoration. Keep logs opt-in; never use recorded replay as acceptance.
- Deferred Planning separation of functional/component tasks from actual application integration/E2E; preserve dependency order and final evidence after review. This is not part of structural cleanup.

## Commands and retained active material

- `npm run test:qualification`, `tests/qualification/qualify-universal.ps1`, `tests/qualification/qualify-systematic-windows.ps1`.
- [Native isolation and repair procedure](isolation/README.md), [local tasks](local/README.md), [analyzer qualification](tdd-01/README.md), [current testing policy](../../docs/TESTING-QUALITY.md).
- [Fingerprint measurement procedure](../../docs/FINGERPRINT_QUALIFICATION.md). Use `npm run test:qualification` from a clean checkout with installed offline dependencies and the supported SDK; the runner retains its reports outside the checkout. Native testkit qualification does not prove deployed Desktop behavior.

## Runner responsibilities

- `npm run test:qualification -- --testkit-only` uses the common test registry, bounded process supervision, SDK probes and retained local reports. Without the flag it deliberately cannot certify the full live architecture.
- The universal PowerShell driver delegates that shared testkit work to this entry point and adds portability, parity, mutation, systematic native and distribution checks.
- The Windows systematic driver runs the shared default suite once, adds native acceptance, isolation, provenance and framework-specific negative controls, and retains exact Git/archive identity and a redacted diagnostic ZIP. Separate coverage profiles repeat tests only when different instrumentation or thresholds are required.
- Local live-model scenario preparation/analysis and the offline analyzer matrix are distinct manual experiments, not additional production test runners.

## Historical evidence

Old reports, handoffs, architecture proposals, and measured baselines remain in Git history, not the active tree. See the [pre-cleanup source](https://github.com/Ermak-P/Knowledge-/tree/428be131357a65afb46ab1fbb3e1f13c7255d8e2/harness-dsh) for earlier documents and their historical links. Do not use old results to qualify the current revision.

## Isolated qualification code

- `tests/qualification/isolation/grant-tree-preflight.ts` is retained for independent offline isolation and safety regression tests. It is not shipped as a production authority. The diagnostic cache and historical environment/publication experiments were removed.
- The superseded schema-only OpenCode agent host has been removed. Cancellation, cleanup and permission scenarios now exercise `createOpenCodeEngineeringRuntime`.

## Coverage entry point

Use `npm run test:coverage -- <profile>` for `unit` (default), `native`, `library`, `acceptance`, `critical`, `critical:per-file` or `systematic-critical`. The existing named commands delegate to the same runner and retain their thresholds and test membership. `npm run test:vendor` verifies offline archive closure and integrity.

The opt-in native P1 C# LSP qualification also accepts
`DSH_KNOWLEDGE_PYTHON` (absolute path to the Python 3.12 environment with
the current Knowledge package installed). With `DSH_CSHARP_LS` configured,
the existing native C# scenario resolves real cross-file references, then
passes their paths to the actual readonly Knowledge stdio MCP. It checks
selection of reviewed local claims, exclusion of an unrelated claim and
withholding stale evidence after a source edit. It also compares the cross-file
reference with the existing lexical extractor, which reports a partial
declaration observation rather than reference coverage. Without the Python setting,
only this cross-component subtest is skipped; the native LSP checks still run.
This does not replace full Desktop/agent acceptance or prove complete
semantic Discovery coverage.
