# Supported runtime settings

Use `overlay.example.yml` for DSH and INSTALL-OPENCODE.md for OpenCode. Keep user overlays outside the installation directory.

- `workspace`: required repository root. All work stays within the assigned scope.
- `planApproval`: auto (default), always, on-request. Manual options are retained for explicit user approval.
- `tddMode`: auto (default), off; a direct request beginning TDD: OFF explicitly opts out of RED, not ordinary verification.
- `maxAttempts`, `recoveryLimits`, `roleOutputLimits`, `agentTextLimit`: bounded execution and recovery. `roleOutputLimits` accepts per-role output token limits from 512 to 65536; defaults remain unchanged. Configure within the selected model's own output capacity. `agentTextLimit` bounds uninterrupted generated characters across transport attempts.
- `fingerprintStrategy`, `fingerprintBudgetMs`, `fingerprintRecoveryBudgetMs`, `fingerprintMetrics`: measured fingerprint options; auto is portable.
- `checkTimeoutMs`, `checkEvidenceDirectory`: controlled checks and optional external evidence.
- `readOnlyTools`, `knowledgeReadTimeoutMs`: exact approved MCP read tools and timeout; `lsp` explicitly opts into native DSH semantic navigation. It is limited to in-workspace queries in eligible managed roles, not a substitute for source inspection or compiler evidence. Configure a trusted offline C# server via the commented native overlay; do not enable it before local qualification. With the Knowledge MCP, use the existing `knowledge_context` optional `source_paths` hint for relevant LSP-returned local C# paths; verify actual source and preserve role restrictions.
- `subagentReasoningEffort`: off when advertised, otherwise inherit.
- `presets`: DSH agent selection; omit unchanged roles (default `standard`), use a named preset or `null` for inherited composition. Unknown roles and invalid values are rejected. OpenCode uses its own agent configuration.

Requirement coverage and blocking test quality are mandatory in every supported workflow. Unknown and removed settings are rejected at mount, even if their old values were harmless. Remove former requirement-audit, advisory-quality and compact-review switches from overlays. Existing audit markers in stored receipts are historical evidence, not configuration. Experimental semantic compilation, evaluated graph and compiler provenance remain opt-in live observations. They do not replace actual build/test execution. The former checkpoint directory/budgets and frozen test proposal settings have been removed. Remove them from existing overlays. Independently confirmed test defects route to Testing with task-local rollback and fresh RED/GREEN, not historical environment reconstruction.

## Local evidence and lock recovery

Keep diagnostic output outside the workspace. `checkEvidenceDirectory` is opt-in; retain and inspect the raw evidence locally, redact proprietary data before sharing, and remove obsolete run directories. Replay a settled retained RED contract using `npm run replay:red -- <contract-path>`; replay is diagnostic only, not current acceptance.

Never remove a live workspace lock. If forced termination or failed teardown leaves `harness-dsh-run.lock` in the Git directory, stop the owning Harness and child processes, inspect its owner metadata, and remove the abandoned lock only after confirming they are no longer running. The lock excludes cooperating Harness processes, not external editors.

Native DSH Session Query is used on demand by the handoff panel for a recorded tool error. Only the session and matching call/result sequence numbers are returned. A missing service, expired log or concurrent trace is reported as unavailable; no history is read by the poll loop. Native Spill Storage may shorten ordinary tool results, but the successful `harness_run` transport preserves the canonical JSON necessary for Resume and SDK qualification. Do not grant workspace agents general access to spill paths outside their repository.

The optional native `harness-dsh-ui` package registers a session-scoped `conversation.view` slot and owner-only DSH Connection RPC. It reuses the existing bounded Host journal and renderer. A watch waits for the journal to change (20-second heartbeat); elapsed durations refresh locally. It does not mount the legacy HTTP route, inject a page script, request model calls, or expose other sessions' journal entries. The legacy `harness-dsh-handoffs` row remains an explicit fallback during Desktop qualification; do not enable both.

## Knowledge writer ownership

`knowledgeWriter` accepts `auto` (default), `standalone` or `harness`.
With native `knowledge-dsh` registered, it is always the sole automatic
Discovery/Learning owner, even when legacy `knowledgeDiscoveryPython` is set.
Harness does not also run its Python collector. Without the native plugin,
`auto` preserves the legacy opt-in Python behavior; `standalone` disables
legacy Harness writes entirely. `harness` explicitly selects legacy ownership
only if no native owner is registered. Remove the external MCP duplicate when
using the standalone plugin. `knowledgeReadTimeoutMs` remains the deadline for
external MCP reads; native reads and their automatic maintenance use the
standalone plugin's independent budgets. Two consecutive actual native
transport failures open the per-run read circuit rather than mistaking an
in-progress update for a failed transport.

## Automatic Knowledge Discovery (legacy opt-in)

`knowledgeDiscoveryPython` is the absolute path to the trusted installed
Knowledge Python interpreter outside the repository. Omit it to preserve the
previous behavior. With it configured, the host runs the fixed
`knowledge scan --root PROJECT --automatic` invocation before Planning and
after a successful final review and trusted acceptance. Both steps use the
same handoff journal, display elapsed time, and record skipped, partial,
successful or failed results. They use the existing `checkTimeoutMs`,
session cancellation, native shell policy and Windows job supervisor.
No agent receives maintenance tools or shell permission. Failures with
confirmed process cleanup are advisory; cancellation or unconfirmed cleanup
uses the existing blocked/cancelled ownership contract. Post-review source
freshness is checked again. Only main produces pending candidates; branch
previews do not modify the main queue. Canonical approval remains explicit.
Automatic extraction is lexical; Planning can use existing native LSP with
the bounded changed-file hints. Update the installed Knowledge package
before enabling this setting, and rebuild the UI from this checkout.

Automatic Knowledge has two host stages: **Актуализация Knowledge** before Planning reads only the remote-default committed sources, while **Обучение Knowledge** after final Reviewing collects exact durable user quotations and primary-backed technical observations. Explicit remember/from-now-on instructions are also retained on blocked runs when cleanup is safe. Existing passive memory is delivered by role. Technical observations remain candidates subject to normal approval; learning cannot authorize execution or change acceptance.
