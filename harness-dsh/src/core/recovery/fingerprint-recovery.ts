import type {WorkspaceFingerprint,UnavailableFingerprint} from '../../contracts/execution-contract.ts'
// One bounded recovery per engineering run. No cached snapshot, no strategy
// change, and no retry of a role, a command or an acceptance gate.
export function fingerprintTimeout(error:unknown) {
  const code=(error as {code?:unknown}|null|undefined)?.code
  return code==='ETIMEDOUT'||code==='FINGERPRINT_BUDGET'
}
export function budgetError(message='workspace fingerprint budget exhausted') {
  return Object.assign(new Error(message),{code:'FINGERPRINT_BUDGET'})
}
export function contentTimeout(reason:unknown) {
  return typeof reason==='string'&&/^(?:budget|budget[- ]exhausted|(?:fingerprint |time )?budget exhausted|(?:fingerprint )?timed?[- ]out|timeout)$/i.test(reason)
}

type FingerprintComputer=(ignore:string[],budget:number,taskId:string|undefined)=>WorkspaceFingerprint
type ReserveRetry=(taskId:string|undefined)=>(outcome:'completed'|'failed')=>void
export function createFingerprintRecovery(compute:FingerprintComputer,assertReady:()=>void,primaryBudgetMs:number,recoveryBudgetMs:number,reserveRetry:ReserveRetry=()=>()=>{}) {
  let effectiveBudgetMs=primaryBudgetMs,retries=0,recovered=false
  const state=()=>({primaryBudgetMs,recoveryBudgetMs,effectiveBudgetMs,retries,recovered})
  const unavailable=(reason:unknown):UnavailableFingerprint=>({available:false,tree:null,reason:String(reason),retryableTimeout:false})
  const attempt=(ignore:string[],budget:number,taskId:string|undefined):WorkspaceFingerprint=>{
    try {
      assertReady()
      const result=compute(ignore,budget,taskId)
      assertReady()
      return result
    }catch(error){return unavailable(error)}
  }
  const fresh=(ignore:string[]=[],taskId?:string):WorkspaceFingerprint=>{
    const first=attempt(ignore,effectiveBudgetMs,taskId)
    if(first?.available&&first.tree||(first.available||first.retryableTimeout!==true)||retries||!recoveryBudgetMs)return first
    let settle
    try{assertReady();settle=reserveRetry(taskId)}catch(error){return unavailable(error)}
    retries++
    // Discard the entire failed attempt, including the first seal; a new
    // complete two-seal/content snapshot is the only possible success.
    const second=attempt(ignore,recoveryBudgetMs,taskId)
    settle(second?.available&&second.tree?'completed':'failed')
    if(second?.available&&second.tree){
      recovered=true
      effectiveBudgetMs=recoveryBudgetMs
    }
    return second
  }
  return {fresh,state}
}
