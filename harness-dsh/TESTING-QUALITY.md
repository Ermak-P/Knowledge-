# Testing quality: NUnit / FluentAssertions

Testing designs cases, writes tests, receives early source-quality feedback from harness_run_check, compiles, runs, fixes and self-reviews within the same activation. The only final model fields are verdict and detail. Harness derives RED selectors from complete current runner evidence; independent source-grounded Verification audits every behavior and relevant case before freezing RED. No new agent or manual approval. Early blocking follows the existing testQualityMode=blocking default; advisory mode retains independent review without hard lexical blocking, and constrained baseline compilation repair remains separate.

NUnit is the authoring policy. Historical runner/parser compatibility with other frameworks is retained; incompatible existing projects are not silently migrated.

Targets (not measured guarantees): first test compilation >=90%; first independent coverage audit acceptance >=90%; zero report retranscription, unexplained RED, omitted requirements or agent loops; median Testing elapsed time reduced >=50% across comparable tasks.

The harness-dsh-agent log emits testingMetrics: firstTestCompilation (true/false/null if no conclusive actual compilation), testCompilationAttempts, qualityBlocks, reusedChecks and outputRejections, plus elapsedMs, tool counts, usage and stop reason. Compare RED authors separately from repair activations. The host reports testingAuditMetrics per task and emits harness-dsh-testing-audit after qualified audits. firstAuditAccepted counts only a first-attempt validated pass; corrected protocols and quality repairs are not first-pass success. No conclusive audit is not a measured pass. Evaluate actual coverage findings, not test counts. Do not count a static block as a compilation failure or blocked runs as completed.

Mutation-style reasoning uses correct/incorrect execution witnesses without extra calls. Full Stryker.NET is deferred until end-to-end stability.
