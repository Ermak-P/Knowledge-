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

Requirement coverage and blocking test quality are mandatory in every supported workflow. Unknown and removed settings are rejected at mount, even if their old values were harmless. Remove former requirement-audit, advisory-quality and compact-review switches from overlays. Existing audit markers in stored receipts are historical evidence, not configuration. Experimental semantic compilation, evaluated graph, compiler provenance, checkpoint and frozen-proposal diagnostics are opt-in and cannot establish production publication authority. Set `experimentalFrozenTestProposal: true` explicitly to generate an unverified proposal outside the workspace; otherwise a diagnosed frozen-test defect blocks the run without launching a proposal agent. See development qualification for limitations. Do not enable experimental features in a production checkout before qualification.
