# Testing quality: NUnit / FluentAssertions

Testing designs cases, writes tests, receives early source-quality feedback from harness_run_check, compiles, runs, fixes and self-reviews within the same activation. The only final model fields are verdict and detail. Harness derives RED selectors from complete current runner evidence; independent source-grounded Verification audits every behavior and relevant case before freezing RED. No new agent or manual approval. Early test-quality blocking and independent review are mandatory; constrained baseline compilation repair remains separate.

NUnit is the authoring policy. Historical runner/parser compatibility with other frameworks is retained; incompatible existing projects are not silently migrated.

Targets (not measured guarantees): first test compilation >=90%; first independent coverage audit acceptance >=90%; zero report retranscription, unexplained RED, omitted requirements or agent loops; median Testing elapsed time reduced >=50% across comparable tasks.

The harness-dsh-agent log emits testingMetrics: firstTestCompilation (true/false/null if no conclusive actual compilation), testCompilationAttempts, qualityBlocks, reusedChecks and outputRejections, plus elapsedMs, tool counts, usage and stop reason. Compare RED authors separately from repair activations. The host reports testingAuditMetrics per task and emits harness-dsh-testing-audit after qualified audits. firstAuditAccepted counts only a first-attempt validated pass; corrected protocols and quality repairs are not first-pass success. No conclusive audit is not a measured pass. Evaluate actual coverage findings, not test counts. Do not count a static block as a compilation failure or blocked runs as completed.

Mutation-style reasoning uses correct/incorrect execution witnesses without extra calls. Full Stryker.NET is deferred until end-to-end stability.

## Infrastructure and repair policy

FluentAssertions is test-method-only. Helpers, setup, teardown and infrastructure must return observations or throw System.Exception with a diagnostic. Source-qualified runner checks reject assertions outside recognizable test methods and ordinary infrastructure exceptions. The lexical source inspection is conservative, not a full Roslyn analysis. Suspicious assertion diagnostics remain visible to Testing.

Architecture has no testApi field. All newly authored C# classes are public (including Program and test fixtures); existing visibility is preserved. Scaffold and final production checks flag recognizable new non-public classes using assigned source and the pre-edit baseline. Complex C# declarations remain subject to compiler and review. Independent plan/coverage review establishes semantic behavior.

Testing may run up to 12 test checks and at least 24 total checks per activation, within the existing recovery/timeout budget. Exact repeated assigned source states and three repeated identical defects are bounded; source hashes are progress hints, never acceptance evidence. The final Testing handoff still requires a fresh complete workspace fingerprint; the structured-output guard only compares controlled receipts.

Classic .sln registrations are generated only for existing, approved SDK projects with unambiguous sibling conventions. The existing additive solution validator, role/path permissions, workspace ownership, file identity and exact before/after bytes protect host-owned writes. Unsupported or ambiguous mappings use the previous exact-edit path. No registrations after RED freeze.

Plan Verification has independent local read/grep/glob and structured_output only. Retained Planning discoveries include original query arguments and bounded excerpts from each tool, with truncation explicitly marked. New-class public visibility overrides legacy repository conventions; no additional plan field is required.

## Compact agent handoffs

Normal Testing, Coding, Scaffold and Verification return verdict/detail; Planning retains its already-minimal planId. Final Reviewing uses optional task issues only when repair routing needs them. A compact independent coverage review receives actual RED evidence, requirements and the full executed case inventory, and must observe assigned source files before pass/rework. The Host checks current snapshots and frozen RED inputs. Per-test prose witnesses and duplicated source anchors are no longer required in ordinary review outputs: semantic correctness is the independent reviewer's aggregate attestation, not a deterministic proof of every witness. Specialized GREEN diagnosis and controlled recovery retain the source-grounded payloads needed for safe routing. Handoff cards distinguish task cycle and stage attempt, and independent review responses remain validating until the Host accepts or rejects them.

## GREEN diagnosis and retry quality

Compact single-test-command diagnosis binds the actual TRX failures and criterion in the host. It requires observed source locations for a defect, not model-copied criterion IDs or excerpts. Mixed causes must remain inconclusive. Multiple test commands retain the prior precise mapping. Source locations establish provenance, not correctness of the explanation.

Before Testing checks, literal unconditional ProjectReference paths are resolved relative to the csproj and checked for existence. A unique assigned existing candidate is suggested; conditions and dynamic MSBuild paths remain MSBuild's responsibility. Console output parsing must allow prompt-prefixed results unless a standalone line is explicitly required. The preflight detects the observed capture/Split/TryParse/Single idiom; independent review traces permitted output variants.

Coding uses the same assigned-source progress hints and bounded checks as Testing (12 test calls, at least 24 total), returning control for independent GREEN diagnosis on repeated failure. Preliminary Coding output guards compare receipts without another full workspace scan; actual final acceptance and independent GREEN retain fresh fingerprints. Automatic .sln registration is attempted before manual edits; a verified referenced sibling can supply conventions when no same-role peer exists. Ambiguous mappings remain manual.


The literal console oracle preflight now follows explicit StreamWriter/MemoryStream/StreamReader captures and independently computes small exact arithmetic when the requirements declare ordinary arithmetic. It rejects numeric substring and prompt-only diagnostic assertions. This is deliberately narrow lexical analysis; semantic review still checks every scenario. Agents' native local discovery is workspace-rooted. Coding returns rework early on an actual failed GREEN with a concrete suspected frozen oracle defect; no automatic root-cause acceptance. Production solution registration uses bounded, literal matching SDK, OutputType and TargetFramework sibling evidence when available; ambiguous conventions still use approved manual edits. The second independent fingerprint seal can reuse only sorted path encoding on exact fresh Git membership, not file metadata/content or a prior fingerprint.

## Test defect recovery after RED

Independent Verification must bind the actual failing GREEN execution to current observed test and production sources. If it confirms a test defect, the Host routes back to Testing rather than asking Coding to implement an incorrect oracle. The Host tracks only exact owned Coding writes, under the existing workspace lock, and restores the original task's production bytes without touching user edits, test sources, Git index, dependencies, SDK or unrelated files. If source identity, scope, current evidence or cleanup cannot be confirmed, it blocks; an unavailable rollback never authorizes a test write.

Invalidate prior acceptance evidence, unlock only the independently diagnosed assigned C# test sources, preserve every previously executed test identity and requirement, and run the normal Testing build/RED and independent coverage review again. Coding resumes only after the replacement RED is verified. A fresh GREEN, independent Verification and final Reviewing are required. The normal attempt and recovery budgets still apply. No historical environment replay, candidate publication, or diagnostic result cache is used. The native fixture checks are not live-model/IPM qualification.

