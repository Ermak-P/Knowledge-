// Keep errors compact and do not infer successful verification from diagnostics.
export function failureClass(reason) {
  const text=String(reason)
  if(/invalid plan path|plan paths must be canonical|duplicate normalized file scope|overlapping (?:coding\/testing scope|file scopes)/i.test(text))return 'invalid-plan-path'
  if(/workspace already locked|lock ownership|record Harness lock ownership|workspace lock retained/i.test(text))return 'workspace-lock'
  if(/fingerprint budget exhausted|fingerprint.*(?:timed? ?out|timeout|unavailable: budget)|ETIMEDOUT/i.test(text))return 'fingerprint-timeout'
  if(/unsupported Git index state|Git-ignored .NET input|not a regular in-tree file/i.test(text))return 'unsupported-workspace-state'
  if(/workspace changed during fingerprint/i.test(text))return 'concurrent-workspace-change'
  if(/workspace changed/i.test(text)&&!/freshness unavailable/i.test(text))return 'workspace-changed'
  if(/EACCES|EPERM|EIO|filesystem access/i.test(text))return 'filesystem-access-failed'
  if(/Command failed: git|spawnSync git|git command failed|fingerprint unavailable: (?:git-missing|not-git|ls-files-failed|status-failed)/i.test(text))return 'git-command-failed'
  if(/freshness unavailable|fingerprint unavailable|establish proposed plan freshness/i.test(text))return 'fingerprint-unavailable'
  return 'engineering-stage-failed'
}
export function blockedResult(runId,failedStage,reason,retrySafe=false) {
  const diagnostic=String(reason).slice(0,2000)
  return {status:'blocked',runId,failedStage,failureClass:failureClass(reason),reason:diagnostic,retrySafe,retryRequiresNewUserTurn:true,recommendedAction:retrySafe?'Correct the diagnostic cause and submit a NEW direct user request. Do not call harness_run again in this turn.':'Inspect the diagnostic and workspace state before a new user request; do not bypass Harness.'}
}
