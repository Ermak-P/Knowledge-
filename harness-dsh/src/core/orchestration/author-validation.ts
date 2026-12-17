import {codingSelfCheckIssue,testingHandoff,testingSelfCheckIssue,completedWithoutRed} from './author-self-check.ts'
import {testingQualityPreflight} from '../testing/testing-author-policy.ts'

// Shared author output validation, independent of host session transport.
export function createAuthorValidation({s,fresh}){
  const stopAuthor=(a,reason)=>{a.authorFailure=reason;a.stopAuthor(reason)}
  const rejectTestingOutput=(a,exec,issue)=>{
    const key=exec.token??exec.callId
    if(key!=null&&a.lastOutputRejectionKey===key)return
    a.lastOutputRejectionKey=key
    const rejection=a.authorOutputGuard.reject(issue,a.authorRevision)
    if(rejection.exhausted){a.invalidOutput=true;stopAuthor(a,'Testing self-check failed without progress ('+rejection.total+' rejected outputs): '+issue)}
  }
  const rejectReviewOutput=(a,exec,issue)=>{
    const key=exec.token??exec.callId
    if(key!=null&&a.lastReviewRejectionKey===key)return
    a.lastReviewRejectionKey=key
    a.auditProtocolRejects=(a.auditProtocolRejects??0)+1
    if(a.mode==='plan-coverage')a.run.planReviewProtocolRejected=(a.run.planReviewProtocolRejected??0)+1
    const rejection=a.reviewOutputGuard.reject(issue,a.observed.size)
    if(rejection.exhausted)stopAuthor(a,'Review output failed without progress ('+rejection.total+' rejected outputs): '+issue)
  }
  const authorCodingIssue=(a,output,deferCurrentWorkspaceCheck=false)=>codingSelfCheckIssue({task:a.state.task,output,receipts:a.authorChecks,compare:s.compareFingerprints,fresh:()=>fresh([],a.state.task.id),deferCurrentWorkspaceCheck})
  const authorTestingResult=(a,output,deferCurrentWorkspaceCheck=false)=>{
    const current=a.state.registrationBaseline?.resumeAuthorGuard&&!a.baselineCompileRepair?a.authorChecks?.get(a.state.task.criteria.find(c=>c.kind==='test')?.id):null
    const actual=current?.classifier==='test_failure'&&current.failures?.length?current.failures:null
    const options={task:a.state.task,mode:a.mode,allowAlreadySatisfied:a.allowAlreadySatisfied,baselineCompileRepair:a.baselineCompileRepair,baselineFailures:actual?actual.map(r=>r.name):a.baselineFailures,recoveryFailures:actual??a.recoveryFailures,baselineRows:actual??a.baselineRows,output,receipts:a.authorChecks}
    if(output?.verdict==='pass'){
      const preflight=testingQualityPreflight({role:a.role,baselineCompileRepair:a.baselineCompileRepair,inspect:()=>a.run.authorTestQuality?.(a.state)??[]})
      if(preflight)return {reason:'Fix test quality findings before claiming pass: '+JSON.stringify(preflight.qualityIssues).slice(0,3500)}
    }
    const alreadyGreen=completedWithoutRed({...options,compare:s.compareFingerprints,fresh:()=>fresh([],a.state.task.id),deferCurrentWorkspaceCheck})
    if(alreadyGreen)return alreadyGreen
    const derived=testingHandoff(options)
    if(derived.reason)return derived
    const reason=testingSelfCheckIssue({...options,output:derived.structured,compare:s.compareFingerprints,fresh:()=>fresh([],a.state.task.id),quality:()=>[],readSource:path=>a.run.readAuthorSource(path),deferCurrentWorkspaceCheck})
    return reason?{reason}:derived
  }
  return {stopAuthor,rejectTestingOutput,rejectReviewOutput,authorCodingIssue,authorTestingResult}
}
