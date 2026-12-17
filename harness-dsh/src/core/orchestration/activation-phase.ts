
export interface ActivationPhaseDetails {
  mode?: string
  repairEvidence?: unknown
  scaffoldRepair?: unknown
  compileRepair?: unknown
  baselineCompileRepair?: unknown
  qualityIssues?: unknown
  coverageIssues?: unknown
  observedRed?: unknown
}

// UI stage names are derived from role and mode, never from a model verdict.
export function activationPhase(role:string,extra:ActivationPhaseDetails):string{
  switch(role){
    case 'verification':
      if(extra.mode==='plan-coverage')return 'plan-coverage-review'
      if(extra.mode==='green-diagnosis')return 'green-diagnosis'
      if(extra.mode==='test-coverage')return 'test-coverage'
      if(extra.mode==='already-satisfied')return 'already-satisfied-review'
      break
    case 'refactoring':
      if(extra.mode==='refactor')return extra.repairEvidence?'refactor-repair':'refactor'
      break
    case 'coding':
      if(extra.mode==='scaffold')return extra.scaffoldRepair?'scaffold-repair':'scaffold'
      break
    case 'testing':
      if(extra.mode==='RED'&&extra.coverageIssues)return 'red-test-coverage-repair'
      if(extra.mode==='RED-repair'){
        if(extra.compileRepair)return extra.baselineCompileRepair?'baseline-compile-repair':'red-compile-repair'
        if(extra.qualityIssues)return 'red-test-quality-repair'
        if(extra.coverageIssues)return 'red-test-coverage-repair'
        if(extra.observedRed)return 'red-test-outcome-repair'
      }
      break
  }
  return role
}
