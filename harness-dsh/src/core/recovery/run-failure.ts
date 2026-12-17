// Keep errors compact and do not infer successful verification from diagnostics.
export function windowsProcessFailure(reason){
  const text=String(reason)
  if(/\bprocess-monitoring-failed\b/i.test(text)||/Win32Exception|Access is denied/i.test(text)&&/SetParentProcessExitCallback|SetExitCallback|EnsureWatchingForExit|GetOrOpenProcessHandle/i.test(text)||/DSH job: (?:could not observe shell parent|process wait failed|exit-code query failed)/i.test(text))return 'process-monitoring-failed'
  if(/\bprocess-start-failed\b/i.test(text)||/Win32Exception|Access is denied/i.test(text)&&/Process\.StartCore|Process\.StartWithCreateProcess/i.test(text)||/DSH job: atomic nested-job process creation failed/i.test(text))return 'process-start-failed'
  return null
}
export function failureClass(reason) {
  const text=String(reason).replace(/^(?:PlanScopeError|PlanValidationError): /,'Error: ')
  // These are trusted host summaries, not guesses based on examples.
  if(/Existing RED crosses task boundary:/i.test(text))return 'invalid-plan-scope'
  if(/^(?:Error: )?(?:Testing did not prepare RED: |invalid RED: )?RED requires actual failing tests; test_pass/i.test(text))return 'red-not-demonstrated'
  if(/^(?:Error: )?Testing repeated forbidden production writes:/i.test(text))return 'testing-production-write-no-progress'
  if(/^(?:Error: )?Testing scope registration failed without progress:/i.test(text))return 'testing-scope-no-progress'
  if(/^(?:Error: )?Testing preparation (?:failed|blocked):/i.test(text))return 'testing-preparation-failed'
  if(/^(?:Error: )?Plan review protocol failed:/i.test(text))return 'plan-review-protocol-failed'
  if(/^(?:Error: )?Plan review blocked:/i.test(text))return 'plan-review-blocked'
  if(/^(?:Error: )?Planning self-check failed:/i.test(text))return 'planning-self-check-failed'
  if(/^(?:Error: )?Testing self-check failed:/i.test(text))return 'testing-self-check-failed'
  if(/^(?:Error: )?Scaffold check compile_failure:/i.test(text))return 'csharp-compilation-failed'
  if(/^(?:Error: )?PLAN_[A-Z_]+ at /i.test(text))return 'invalid-plan-scope'
  if(/^(?:Error: )?unrelated plan correction changed test framework/i.test(text))return 'invalid-plan-scope'
  if(/^(?:Error: )?invalid cross-assembly API contract/i.test(text))return 'invalid-cross-assembly-api-contract'
  if(/^(?:Error: )?(?:inaccessible scaffold test API|scaffold API repair changed friend-assembly declarations)/i.test(text))return 'inaccessible-scaffold-test-api'
  if(/^(?:Error: )?unsupported DSH output schema:|^JsonSchemaError: unsupported JSON schema:/i.test(text))return 'unsupported-dsh-output-schema'
  if(/^(?:Error: )?invalid C# console entry-point contract/i.test(text))return 'invalid-console-entry-point-contract'
  if(/^(?:Error: )?scaffold compilation repair made no changes/i.test(text))return 'scaffold-repair-no-progress'
  if(/^(?:Error: )?(?:planning|coding|testing|refactoring|verification|reviewing) failed: agent-no-progress/i.test(text))return 'agent-no-progress'
  if(/^(?:Error: )?(?:planning|coding|testing|refactoring|verification|reviewing) failed: max-tokens/i.test(text))return 'agent-output-limit'
  if(/^(?:Error: )?(?:planning|coding|testing|refactoring|verification|reviewing) failed: invalid-structured-output/i.test(text))return 'invalid-structured-output'
  if(/^(?:Error: )?(?:planning|coding|testing|refactoring|verification|reviewing) failed: unexpected-agent-termination/i.test(text))return 'unexpected-agent-termination'
  if(/^(?:Error: )?semantic verdict contract:/i.test(text))return 'invalid-semantic-verdict-contract'
  if(/^(?:Error: )?Coding made no changes; unchanged failing inputs/i.test(text))return 'coding-no-progress'
  if(/^(?:Error: )?repeated GREEN failure after repair:/i.test(text))return 'green-repeated-failure'
  if(/^(?:Error: )?repair limit reached for .*; last trusted failure:/i.test(text))return 'green-repair-limit'
  if(/^(?:Error: )?recovery (?:attempt|defect|time|token|agent restart|diagnosis|transient retry) budget exhausted:/i.test(text))return 'recovery-budget-exhausted'
  if(/^(?:Error: )?GREEN diagnosis evidence rejected:/i.test(text))return 'green-diagnosis-evidence-rejected'
  if(/^(?:Error: )?(?:GREEN test-defect:|controlled test repair unavailable:|task-local Coding rollback)/i.test(text))return 'green-test-defect'
  if(/^(?:Error: )?GREEN contract-defect:/i.test(text))return 'green-contract-defect'
  if(/^(?:Error: )?GREEN insufficient-evidence:/i.test(text))return 'green-insufficient-evidence'
  if(/^(?:Error: )?GREEN test_failure;/i.test(text))return 'green-test-failure'
  if(/\b(?:GREEN compile_failure|RED requires actual failing tests; compile_failure)\b/i.test(text))return 'csharp-compilation-failed'
  if(/^(?:Error: )?(?:invalid RED: )?RED test quality failed/i.test(text))return 'red-test-quality-failed'
  if(/^(?:Error: )?(?:invalid RED: )?RED parameterized inventory mismatch/i.test(text))return 'red-test-inventory-changed'
  if(/^(?:Error: )?(?:invalid RED: )?RED message mismatch/i.test(text))return 'red-message-mismatch'
  if(/^(?:Error: )?(?:invalid RED: )?RED test outcome mismatch/i.test(text))return 'red-test-outcome-mismatch'
  if(/^(?:Error: )?invalid RED contract/i.test(text))return 'invalid-red-contract'
  if(/^(?:Error: )?(?:invalid RED: )?RED requires actual failing tests; test_pass/i.test(text))return 'red-not-demonstrated'
  if(/^(?:Error: )?(?:invalid RED: )?RED (?:repair removed|removed previously executed|did not execute every)/i.test(text))return 'red-test-inventory-changed'
  if(/invalid plan path|plan paths must be canonical|duplicate normalized file scope|overlapping (?:coding\/testing scope|file scopes)/i.test(text))return 'invalid-plan-path'
  if(/criterion target does not exist or belong to the current or earlier task|build target must exist or be created|test target is not a discovered or planned|reviews protected file .* outside its writable scope|invalid new test project layout|Coding scope contains tests|Testing scope contains production file|C# changes require|planning cannot return both tasks and clarification/i.test(text))return 'invalid-plan-scope'
  if(/workspace already locked|lock ownership|record Harness lock ownership|workspace lock retained/i.test(text))return 'workspace-lock'
  if(/workspace changed during fingerprint/i.test(text))return 'concurrent-workspace-change'
  if(/(?:inputs changed during RED|production changed before RED)/i.test(text))return /fingerprint unavailable/i.test(text)?'fingerprint-unavailable':'concurrent-workspace-change'
  if(/unsupported Git index state|Git-ignored .NET input|not a regular in-tree file/i.test(text))return 'unsupported-workspace-state'
  const processFailure=windowsProcessFailure(text)
  if(processFailure)return processFailure
  if(/EACCES|EPERM|EIO|filesystem access|UnauthorizedAccessException|Access to the path [^\r\n]+ is denied|DSH job control directory probe failed/i.test(text))return 'filesystem-access-failed'
  if(/Access is denied|Win32Exception\s*\(5\)|\baccess-denied-unclassified\b/i.test(text))return 'access-denied-unclassified'
  if(/DSH sandbox preflight failed|native sandbox policy missing during preflight/i.test(text))return 'sandbox-preflight-failed'
  if(/fingerprint budget exhausted|fingerprint.*(?:timed? ?out|timeout|unavailable: budget)|ETIMEDOUT/i.test(text))return 'fingerprint-timeout'
  if(/workspace changed/i.test(text)&&!/freshness unavailable/i.test(text))return 'workspace-changed'
  if(/Command failed: git|spawnSync git|git command failed|fingerprint unavailable: (?:git-missing|not-git|ls-files-failed|status-failed)/i.test(text))return 'git-command-failed'
  if(/freshness unavailable|fingerprint unavailable|establish proposed plan freshness/i.test(text))return 'fingerprint-unavailable'
  if(/invalid RED contract/i.test(text))return 'invalid-red-contract'
  if(/^(?:Error: )?Scaffold check infra_failure:/i.test(text))return 'scaffold-build-unverified'
  if(/^(?:Error: )?Scaffold check build_failure:/i.test(text))return 'dotnet-build-failed'
  if(/^(?:Error: )?Testing check compile_failure:/i.test(text))return 'csharp-compilation-failed'
  if(/^(?:Error: )?Testing check timed_out:/i.test(text))return 'test-execution-timeout'
  if(/^(?:Error: )?Testing check cancelled:/i.test(text))return 'test-execution-cancelled'
  if(/^(?:Error: )?Testing check (?:infra_failure|not_discovered):/i.test(text))return 'test-execution-unverified'
  if(/\berror\s+CS\d+\s*:/i.test(text))return 'csharp-compilation-failed'
  if(/\berror\s+NU\d+\s*:/i.test(text))return 'nuget-restore-failed'
  if(/\berror\s+(?:MSB|NETSDK)\d+\s*:/i.test(text))return 'dotnet-build-failed'
  if(/\binvalid RED: RED requires actual failing tests; (?:infra_failure|not_discovered)/i.test(text))return 'test-execution-unverified'
  if(/no fresh TRX results/i.test(text))return 'test-results-unavailable'
  return 'engineering-stage-failed'
}
export function blockedResult(runId,failedStage,reason,retrySafe=false) {
  const diagnostic=String(reason).slice(0,2000),classification=failureClass(reason)
  const jobAccess=classification==='filesystem-access-failed'&&/Windows \.NET job did not arm|DSH job control directory probe failed|DSH sandbox preflight/i.test(String(reason))
  const recommendedAction=jobAccess
    ?'End this turn. Ask the user to diagnose native Windows workspace sandbox access (including ACL inheritance and the shell token) in a separate diagnostic session; do not run skill, shell, ACL repair or repository reads from this blocked engineering turn. Retry only after the user verifies that the native sandbox can create and delete a file in the control directory.'
    :['agent-no-progress','agent-output-limit'].includes(classification)?'End this turn. Report the interrupted agent and exact generation limit diagnostic. The bounded agent recovery was exhausted; do not claim context overflow, change the model output limit, or continue with unverified work. A new user request is required.':['invalid-cross-assembly-api-contract','inaccessible-scaffold-test-api'].includes(classification)?'End this turn. Report the exact access contract or scaffold diagnostic. Do not guess friend configuration, expand scope or bypass the compiler; a new direct user request is required.':classification==='recovery-budget-exhausted'?'End this turn. Report the exhausted recovery budget, preserved workspace and last trusted failure. Do not restart the workflow, repeat deterministic checks or change frozen tests.': ['green-diagnosis-evidence-rejected','green-test-defect','green-contract-defect','green-insufficient-evidence'].includes(classification)?'End this turn. Report the exact trusted GREEN result and counts from lastFailure first. Separately identify the independent interpretation or rejected evidence. Do not modify frozen tests, invent runner values, claim GREEN or run more tools. A safe Testing restart was unavailable or exhausted; a separate user request is required.':classification==='unsupported-dsh-output-schema'?'End this turn. Report the unsupported DSH schema keyword and exact location. This is a Harness/DSH compatibility defect, not an agent failure or a compiler error. Do not retry the same schema or change source files.':classification==='invalid-console-entry-point-contract'?'End this turn. Report the invalid entry-point contract and that read-only planning correction was exhausted. Do not ask for known requirements again or modify the workspace.':classification==='scaffold-repair-no-progress'?'End this turn. Report the compiler diagnostics and unchanged source inputs; no repeated compilation was performed.':classification==='invalid-semantic-verdict-contract'?'End this turn. Report the exact missing, unexpected or duplicate semantic IDs, inconsistent verdict or missing observed file evidence. The bounded read-only correction failed; do not infer a build/test failure or request a repeated deterministic check.': ['coding-no-progress','green-repeated-failure','green-repair-limit','green-test-failure'].includes(classification)?'End this turn. Report the exact trusted GREEN diagnostic and lastFailure (if present): failed test names, observed messages and repair outcome. Do not invent a root cause or rerun unchanged inputs. A new user request is required.': ['red-test-quality-failed','red-message-mismatch','red-test-outcome-mismatch','red-not-demonstrated','red-test-inventory-changed','invalid-red-contract'].includes(classification)?'End this turn. Quote the exact RED diagnostic and counts. Do not infer missing names from examples, call an assertion mismatch an infrastructure failure, claim RED was verified, or force tests to fail. Repair limits have been enforced.':classification==='process-monitoring-failed'?'End this turn. Report that process monitoring failed. Inspect the actual testhost stack in a separate diagnostic session; do not infer filesystem ACL problems or change the sandbox.':classification==='access-denied-unclassified'?'End this turn. Access was denied, but the failing operation is not established. Inspect diagnostic evidence; do not assume a filesystem ACL problem.':classification==='sandbox-preflight-failed'?'End this turn. Report the exact native sandbox preflight failure. Check the native shell/session policy and listed directories in a separate diagnostic session; do not change ACLs or bypass the sandbox.':classification==='invalid-plan-scope'?(/^((Error: )?TDD baseline unavailable: )?Existing RED crosses task boundary:/.test(diagnostic)?'End this turn. Report the proven cross-task RED conflict and preserve all existing files and tests. An explicit RESUME starts a fresh plan from the original request; never mutate the accepted plan or rerun this turn.':'End this turn. Report the invalid plan target or scope as a Harness planning/validation issue, not a timeout or missing user requirement. Do not ask the user to repeat known requirements, discover files, or retry in this turn. Submit a new request after the plan defect is corrected.'):retrySafe?'Correct the diagnostic cause and submit a NEW direct user request. Do not call harness_run again in this turn.':'End this turn. Report failedStage, failureClass and the exact reason already returned. Do not inspect files or invoke any further tools. Any separate diagnosis or retry requires a new direct user request.'
  return {status:'blocked',runId,failedStage,failureClass:classification,reason:diagnostic,retrySafe,retryRequiresNewUserTurn:true,recommendedAction}
}
