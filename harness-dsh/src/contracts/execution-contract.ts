// Normalized contracts at trusted host boundaries; never use a model verdict
// as a runner receipt. Runtime validation is independent of TS type stripping.
export type RequirementKind='behavior'|'structural'
export interface Requirement {id:string;quote:string;description:string;kind:RequirementKind}
export interface Criterion {id:string;kind:'build'|'test'|'file'|'review';target:string;desc:string;covers?:string[];coverage?:RequirementKind}
export interface TaskScope {id:string;objective:string;codingFiles:string[];testFiles:string[];sharedFiles?:string[];tdd:boolean;context?:string;requirements?:Requirement[]}
export interface ArchitectureTask extends TaskScope {architectureOnly:true;testRoots:string[];requirements:Requirement[];testFiles:[];criteria:[]}
export interface ExecutionTask extends TaskScope {criteria:Criterion[];testFramework?:'nunit'|'mstest'|'xunit'}
export interface PlanningDiagnostic {code:string;path:string;reason:string}
export type PlanValidation<T>={valid:false;diagnostics:PlanningDiagnostic[]}|{valid:true;diagnostics:PlanningDiagnostic[];clarification:true}|{valid:true;diagnostics:PlanningDiagnostic[];plan:T[]}
export type ExecutionValidation={valid:false;diagnostics:PlanningDiagnostic[]}|{valid:true;diagnostics:PlanningDiagnostic[];task:ExecutionTask}
export type AvailableFingerprint={available:true;tree:string}
export type UnavailableFingerprint={available:false;tree:null;reason?:string;retryableTimeout?:boolean}
export type WorkspaceFingerprint=AvailableFingerprint|UnavailableFingerprint
export type FingerprintComparison=(a:WorkspaceFingerprint,b:WorkspaceFingerprint)=>string
export interface CheckCriterion {kind:'build'|'test'|'file'|'project-facts';target:string;id?:string;[option:string]:unknown}
// Original long TRX text remains on the existing runner row, never in JSON
// summaries or acceptance evidence. The bounded qualification view is unchanged.
export const retainedTestDiagnostic=Symbol('retainedTestDiagnostic')
export interface CheckResult {kind:CheckCriterion['kind'];outcome:'pass'|'fail'|'unverified';fingerprint:WorkspaceFingerprint;classifier?:string;policyMode?:string|null;cleanupIncomplete?:boolean;[detail:string]:unknown}
export interface CheckReceipt {criterion:string;policyMode:string|null;value:CheckResult}
export function availableFingerprint(value:unknown):value is AvailableFingerprint{
  if(!value||typeof value!=='object')return false
  const fp=value as Partial<AvailableFingerprint>
  return fp.available===true&&typeof fp.tree==='string'&&fp.tree.length>0
}
export function cacheableCheck(criterion:CheckCriterion,value:CheckResult|undefined):value is CheckResult{
  if(!value||value.cleanupIncomplete||value.kind!==criterion.kind||!['pass','fail'].includes(value.outcome)||!availableFingerprint(value.fingerprint))return false
  if(criterion.kind==='test')return value.classifier==='test_pass'&&value.outcome==='pass'||value.classifier==='test_failure'&&value.outcome==='fail'
  return ['build','file'].includes(criterion.kind)
}
export function createCheckReceipt(criterion:CheckCriterion,value:CheckResult|undefined):CheckReceipt|undefined{
  if(!cacheableCheck(criterion,value))return undefined
  return {criterion:JSON.stringify(criterion),policyMode:value.policyMode??null,value}
}
