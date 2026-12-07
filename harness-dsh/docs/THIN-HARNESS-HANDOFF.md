# Thin Harness — Codex qualification handoff

## Scope and baseline

Work on `tdd`, in `harness-dsh`. Do not modify main or the user's IPM checkout. Baseline revision: `be2819071e36c1f6b41403066c7b0dee5cc77fcb`. See [THIN-HARNESS-BASELINE.md](THIN-HARNESS-BASELINE.md). All three recorded Calculator runs were blocked; these are not successful performance baselines.

## Implemented, not yet natively qualified

- Reuse the existing stalegreen/workspace seal and lock. Report fingerprint differences at read-only planning, approval and correction boundaries. Do not classify metadata changes as content changes.
- Prevent external MCP rediscovery in plan correction; retain original request and known facts. Local reads remain possible.
- Opt-in `discoveredFacts: true`: evaluate at most two relevant existing projects via the existing supervised MSBuild runner, not arbitrary shell or solution load. Bind known unchanged test-project framework to planning. No new dependency. Failed evaluation may fall back only on confirmed unchanged workspace and clean process termination.
- Compact role prompts, remove accumulated Calculator-specific recipes. The static prompt block decreased from 35,951 to 9,710 characters before the small advisory wording addition; actual token reduction must be measured.
- Opt-in `testQualityMode: 'advisory'`: lexical quality findings become bounded leads for independent, source-grounded RED review. No bypass of actual runner failures, exact case identity, frozen inputs or independent review. Default remains `blocking`.
- Protect earlier tasks' frozen assigned and evaluated test inputs from subsequent agents' write tools. Continue checking digests and external changes.
- Include Host fingerprint metrics in normal results and deterministic summaries in exception results. Do not equate a DSH turn ending with engineering success.

## Codex work, in order

1. Obtain complete checkout including existing vendored/offline assets. Use a Node version allowed by package.json and actual SDK where needed. Execute `npm test`, `npm run test:native`, `npm run test:library`, `npm run test:acceptance` and relevant existing systematic tests. Report exact commands, pass/fail/skip and environment. Fix actual regressions; never silence assertions. New lifecycle and supervised evaluator tests were added but the full suite was not executable in ChatGPT's environment.
2. Qualify discovery on Windows PowerShell 5.1 and real DSH native shell. Test single/multi-target, existing test framework, unavailable SDK, cancellation, cleanup, concurrent source changes, no secret-bearing metadata, and no solution-wide restore/build. Verify the project selection and fact normalization against real IPM layouts.
3. Reproduce last planning fingerprint discrepancy. Distinguish content, tracked/untracked set and metadata drift. Do not exempt paths, downgrade the lock, or allow retry against an unapproved changed plan. Add diagnostics only where evidence is available.
4. Qualify advisory mode on existing negative fixtures: wrong assertion oracle, broad exception, parameterized rows, no tests, skipped tests, compiler errors, baseline failures, lost identity, changed source and stale receipts. Independent reviewer must demonstrate both correct and violating behavior using actual sources. Preserve RED/Freeze/GREEN and final verification. Keep strict mode until equivalent protection is demonstrated.
5. Measure legacy vs compact prompts, discovery and advisory mode independently on identical tasks/settings. Prefer removal of proven redundant checks/reads and recovery loops over raising budgets. Do not rewrite recovery FSM or replace lexical symbol routing with Roslyn until equivalence and offline installation can be demonstrated.
6. Investigate real DSH termination API with a minimal PoC. In upstream commit `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`, agent-loop/src/agent.ts calls `agent/turn-stopping` when already considering a terminal turn; this is not evidence of a tool-driven forced completion API. Do not claim such a mechanism works until observed. Preserve authoritative Host results regardless of model prose. Check tool masking behavior in actual DSH.
7. Provide an offline-compatible setup/config diff, run commands and exact commit. Do not enable experimental flags by default until qualified. Commit fixes to tdd. Do not merge to main.

## User acceptance after Codex

Repeat the same Calculator task in disposable/reset test workspaces, same DSH version, local model and settings; target five consecutive successful verified runs with no manual intervention after the planned approval gate. Compare failure rate, wall time, tokens by role, fingerprint duration/count, discovery reads, recovery activations. Then validate representative real IPM tasks. Record exact version, config and artifacts. No claim of successful native execution or performance improvement without evidence.

## Known limits

No full native/SDK/Windows tests executed during this ChatGPT pass (local checkout unavailable via DNS, no SDK/PowerShell, local Node version outside package's supported range). Isolated pure-function/prompt assertions passed; added integration tests remain to be executed. The exact cause of prior workspace drift remains unknown. The full Thin Harness redesign is not complete; Roslyn replacement and recovery FSM reduction remain qualification-led work.
