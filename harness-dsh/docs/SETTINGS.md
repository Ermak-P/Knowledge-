# Supported runtime settings

Use `overlay.example.yml` for DSH and INSTALL-OPENCODE.md for OpenCode. Keep user overlays outside the installation directory.

- `workspace`: required repository root. All work stays within the assigned scope.
- `planApproval`: auto (default), always, on-request. Manual options are retained for explicit user approval.
- `tddMode`: auto (default), off; a direct request beginning TDD: OFF explicitly opts out of RED, not ordinary verification.
- `maxAttempts`, `recoveryLimits`, `roleOutputLimits`, `agentTextLimit`: bounded execution and recovery.
- `fingerprintStrategy`, `fingerprintBudgetMs`, `fingerprintRecoveryBudgetMs`, `fingerprintMetrics`: measured fingerprint options; auto is portable.
- `checkTimeoutMs`, `checkEvidenceDirectory`: controlled checks and optional external evidence.
- `readOnlyTools`, `knowledgeReadTimeoutMs`: exact approved MCP read tools and timeout.
- `subagentReasoningEffort`: off when advertised, otherwise inherit.
- `presets`: DSH agent selection; OpenCode uses its own agent configuration.

Requirement coverage and blocking test quality are mandatory in every supported workflow. Unknown and removed settings are rejected at mount, even if their old values were harmless. Remove former requirement-audit, advisory-quality and compact-review switches from overlays. Existing audit markers in stored receipts are historical evidence, not configuration. Experimental semantic compilation, evaluated graph and compiler provenance remain opt-in live observations. They do not replace actual build/test execution. The former checkpoint directory/budgets and frozen test proposal settings have been removed. Remove them from existing overlays. Independently confirmed test defects route to Testing with task-local rollback and fresh RED/GREEN, not historical environment reconstruction.

## Local evidence and lock recovery

Keep diagnostic output outside the workspace. `checkEvidenceDirectory` is opt-in; retain and inspect the raw evidence locally, redact proprietary data before sharing, and remove obsolete run directories. Replay a settled retained RED contract using `npm run replay:red -- <contract-path>`; replay is diagnostic only, not current acceptance.

Never remove a live workspace lock. If forced termination or failed teardown leaves `harness-dsh-run.lock` in the Git directory, stop the owning Harness and child processes, inspect its owner metadata, and remove the abandoned lock only after confirming they are no longer running. The lock excludes cooperating Harness processes, not external editors.
