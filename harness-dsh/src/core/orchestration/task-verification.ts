import {verificationSchema} from './role-schemas.ts'
import {frozenTestEvidence,frozenTestPath} from './role-policy.ts'
import {semanticVerdictError} from '../evidence/evidence-book.ts'
import {diagnosedRepairPaths,observedProductionRepairPaths} from '../testing/repair-scope.ts'
import {classifyGreen,greenDiagnosticInput,groundedGreenDiagnosisSchema,groundedGreenInput,validateGroundedGreenDiagnosis,compactGreenDiagnosisSchema,compactGreenEligible,compactGreenDiagnosis} from '../testing/test-review-policy.ts'

// A single trusted verification path for task acceptance and GREEN diagnosis.
export function createTaskVerification({host,book,request,signal,progress,check,child,settleReview,taskPrompt,recovery}){
  const rememberGreen=(s,g)=>{
    if(!g.failure)return
    const observation=recovery.recordGreenFailure(s.task.id,g,frozenTestEvidence(s)?.commandHash??null,s.lastGreenFailure)
    s.lastGreenFailure=observation.failure
    s.greenPassed=false
    progress('green-failure',s.task,g.reason)
    if(observation.stop)throw Error('repeated GREEN failure after repair: '+observation.reason+'; '+g.reason)
  }
  const diagnose=async(s,g)=>{
    const seal=frozenTestEvidence(s),existing=seal?.kind==='already-satisfied'
    const diagnosticTask=existing?{...s.task,codingFiles:[...new Set([...book.tasks.values()].filter(t=>t===s||t.lastAcceptedSnapshot?.available).flatMap(t=>t.task.codingFiles))].filter(p=>/\.cs$/i.test(p)&&!frozenTestPath(book.tasks.values(),p))}:s.task
    const route=classifyGreen(g,diagnosticTask)
    const reassessment=s.lastGreenFailure?.reassessment
    const id=s.task.id
    if(route==='production-defect'||route==='review')recovery.beginGreenDiagnosis(id,route)
    if(route==='production-defect'){
      if(existing)throw Error('Existing behavior requires a reproduced failing frozen test, not only compiler diagnostics')
      return g.reason
    }
    if(route!=='review')throw Error('GREEN diagnosis unavailable: '+g.reason)
    const evidence=greenDiagnosticInput(g)
    if(!evidence)throw Error('GREEN diagnosis: incomplete actual failure evidence; '+g.reason)
    if(!host.checkTdd?.(s,seal))throw Error('GREEN diagnosis: frozen inputs changed')
    if(typeof host.readReviewSource!=='function'||typeof host.confirmReviewSnapshot!=='function')throw Error('GREEN diagnosis: source binding capabilities unavailable')
    const diagnosticInventory=groundedGreenInput(evidence)
    if(!diagnosticInventory)throw Error('GREEN diagnosis: missing diagnostic inventory; '+g.reason)
    const compact=compactGreenEligible(diagnosticTask,evidence)
    const payload={...taskPrompt(s),task:diagnosticTask,mode:'green-diagnosis',request,compactDiagnosis:compact,actualGreenFailures:evidence,
      diagnosticInventory,...(reassessment?{reassessment:{previousDiagnosis:reassessment.previousDiagnosis,instruction:'The previous independently diagnosed repair did not resolve the same verified failure. Reassess the cause and responsible stage against actual sources and runner evidence. Do not repeat the former repair merely because it was previously approved. Return insufficient-evidence unless a different responsible stage or a materially different source-grounded repair strategy can be established.'}}:{}),executionContext:{commandHash:seal.commandHash,
        redCompilerIdentity:seal.semanticCompilation?.compilerProvenance?.identity??null,
        greenCompilerIdentity:g.run.semanticCompilation?.compilerProvenance?.identity??null}}
    let reviewed,invalid,diagnosticCorrection
    for(let attempt=0;attempt<2;attempt++){
      reviewed=await child('verification',s,{...payload,...(invalid||diagnosticCorrection?{reviewCorrection:invalid??diagnosticCorrection}: {})},compact?compactGreenDiagnosisSchema:groundedGreenDiagnosisSchema)
      if(!reviewed.fingerprint?.available||book.lib.s.compareFingerprints(g.run.fingerprint,reviewed.fingerprint)!=='same'||!host.checkTdd(s,seal))throw Error('GREEN diagnosis evidence stale; '+g.reason)
      const validated=compact?compactGreenDiagnosis(diagnosticTask,evidence,reviewed,host.readReviewSource):validateGroundedGreenDiagnosis(diagnosticTask,evidence,diagnosticInventory,reviewed,host.readReviewSource)
      invalid=validated.error
      if(!invalid)reviewed={...reviewed,structured:validated.structured}
      if(invalid)settleReview(reviewed,'rejected',invalid)
      if(!invalid){
        if(attempt===0&&reviewed.structured.classification==='insufficient-evidence'){
          settleReview(reviewed,'rework','Independent diagnosis was inconclusive; retry with missing evidence.')
          diagnosticCorrection='The first independent diagnosis was inconclusive. Identify missing evidence, reread the actual assigned sources and stack traces, distinguish mixed causes, and return insufficient-evidence again if no safe owner can be established. Do not invent facts or modify files.'
          continue
        }
        break
      }
    }
    if(invalid)throw Error('GREEN diagnosis evidence rejected: '+invalid+'; '+g.reason)
    if(!host.confirmReviewSnapshot(reviewed.fingerprint,id))throw Error('GREEN diagnosis evidence stale after source binding; '+g.reason)
    const d=reviewed.structured
    settleReview(reviewed,['production-defect','test-defect'].includes(d.classification)?'rework':'completed','Independent diagnosis accepted: '+d.classification+'; '+d.detail)
    s.lastGreenFailure={...s.lastGreenFailure,independentDiagnosis:d}
    if(existing){
      if(d.classification!=='production-defect'||!host.qualifySatisfiedRegression)throw Error('Existing regression has no independently proven production repair: '+d.detail)
      const paths=observedProductionRepairPaths([...book.tasks.values()].filter(t=>t===s||t.lastAcceptedSnapshot?.available).map(t=>t.task),d.paths.filter(p=>diagnosticTask.codingFiles.includes(p)),reviewed.observedPaths)
      if(!paths.length||paths.some(p=>frozenTestPath(book.tasks.values(),p))||recovery.decide(id,'existing-regression',{verified:true,safe:!!host.checkTdd(s,seal)},d.detail).action!=='qualify')throw Error('Existing regression production scope unavailable')
      s.regressionCodingPaths=paths
      const qualified=await host.qualifySatisfiedRegression(s,seal,g.run,signal)
      if(!qualified?.red?.valid||!qualified.baseline?.comparable||!host.checkTdd(s,qualified.red))throw Error('Existing regression requires reproduced RED')
      s.red=qualified.red;s.redBaseline=qualified.baseline;s.satisfied=undefined;s.greenPassed=false
      recovery.resolveGreenRepair(id,'production-defect',{diagnosis:d})
      return 'Independently diagnosed regression of previously accepted behavior: '+d.detail
    }
    if(d.classification==='test-defect'){
      const paths=diagnosedRepairPaths(s,book.tasks.values(),reviewed)
      if(!paths.length||typeof host.restartTesting!=='function')throw Error('controlled test repair unavailable: no safe task-local Testing restart; trusted GREEN: '+g.reason+'; independent interpretation: '+d.detail)
      recovery.resolveGreenRepair(id,d.classification,{previousClassification:reassessment?.previousClassification,previousDiagnosis:reassessment?.previousDiagnosis,diagnosis:d})
      s.testingRepair={red:s.red,paths,diagnosis:d,reason:g.reason,reviewSnapshot:reviewed.fingerprint}
      progress('testing-restart',s.task,d.detail)
      return 'Independent Verification identified a test defect: '+d.detail
    }
    if(d.classification!=='production-defect')throw Error('GREEN '+d.classification+': trusted GREEN: '+g.reason+'; independent interpretation: '+d.detail)
    recovery.resolveGreenRepair(id,d.classification,{previousClassification:reassessment?.previousClassification,previousDiagnosis:reassessment?.previousDiagnosis,diagnosis:d})
    return 'Trusted GREEN: '+g.reason+'; independent production-defect interpretation: '+d.detail
  }
  // One independent GREEN disposition for interrupted, normal and repair
  // Coding. Scope reconciliation still belongs to the Host.
  const checkGreen=async s=>{
    const g=await host.green(s,s.red,signal)
    check()
    if(g.status==='fail'){
      s.greenPassed=false;rememberGreen(s,g)
      return {...g,repair:await diagnose(s,g)}
    }
    if(g.status==='pass')recovery.finishGreenAttempt(s.task.id,true)
    return g
  }
  const verify=async(s,initialGate=undefined,advisorySnapshot=undefined,deferPassToBatch=false)=>{
    progress('verification',s.task)
    const evaluate=async(initial=false)=>{
      const gate=initial?(initialGate??await book.evaluateInitial(s)):await book.evaluate(s)
      check()
      progress('gate',s.task,gate.status+(gate.details.length?': '+JSON.stringify(gate.details):''))
      return gate
    }
    // A snapshot from the immediately preceding trusted GREEN is advisory
    // only: use it to identify missing work without two additional scans.
    // No provisional verdict may authorize acceptance or a repair.
    let gate
    if(!initialGate&&advisorySnapshot?.available&&advisorySnapshot.tree&&host.check){
      await book.drain()
      const provisional=await book.evaluateAt(s,advisorySnapshot)
      // The mandatory live group gate (and prefix gate before repair)
      // qualifies this scheduling-only pass in the final sweep.
      if(deferPassToBatch&&provisional.status==='pass')return {...provisional,provisional:true}
      if(provisional.status==='blocked'&&provisional.details.length&&provisional.details.every(d=>d.recheck||d.reason==='missing or stale independent semantic review'))gate=provisional
    }
    const advisory=!!gate
    if(!gate)gate=await evaluate(true)
    if(gate.status==='pass')return gate
    // Deterministic work is executed by the trusted host only when missing or stale.
    // Fresh failed evidence is not retried until Coding repairs it.
    if(host.check){
      const checks=s.task.criteria.filter(c=>gate.details.some(d=>d.id===c.id&&(d.recheck||s.satisfied&&c.kind==='test'&&d.reason==='actual check failed')))
      // A failed build can prevent tests from running at all. Repair it first.
      if(gate.details.some(d=>d.reason==='actual check failed'&&s.task.criteria.some(c=>c.id===d.id&&c.kind==='build')))return {...gate,status:'fail'}
      let lastCheckSnapshot
      for(const c of checks.sort((a,b)=>Number(b.kind==='build')-Number(a.kind==='build'))){
        check()
        const result=await host.check(s,c,signal)
        check()
        if(frozenTestEvidence(s)&&c.kind==='test'&&result?.failure){
          const observation={status:result.outcome==='fail'?'fail':'blocked',run:result,failure:result.failure,reason:result.reason}
          rememberGreen(s,observation)
          if(result.outcome==='fail'){
            const existing=!!s.satisfied
            const reason=await diagnose(s,observation)
            if(existing)return {status:'fail',details:[{reason}]}
            if(s.testingRepair)return {status:'fail',details:[{reason:s.testingRepair.diagnosis.detail}]}

          }
        }
        if(c.kind==='build'&&result?.outcome==='fail'){
          gate=await evaluate()
          return {...gate,status:'fail'}
        }
        if(result?.outcome==='unverified')return evaluate()
        if(c.kind==='test'&&result?.outcome==='pass')recovery.finishGreenAttempt(s.task.id,true)
        lastCheckSnapshot=result?.outcome==='pass'?result.fingerprint:undefined
      }
      if(checks.length){
        // Use the last trusted check only for scheduling a read-only semantic
        // role. It cannot authorize a pass, failure or skip of the final gate.
        let pendingReview
        if(lastCheckSnapshot?.available&&lastCheckSnapshot.tree){
          await book.drain()
          const candidate=await book.evaluateAt(s,lastCheckSnapshot)
          // In a final sweep with no queued repairs, a provisional pass may
          // advance scheduling only. The caller must confirm the entire batch
          // with a fresh pair before launching Reviewing. Failures, missing
          // evidence and semantic judgments retain their own live gates.
          if(deferPassToBatch&&candidate.status==='pass')return {...candidate,provisional:true}
          if(candidate.status==='blocked'&&candidate.details.length&&candidate.details.every(d=>s.task.criteria.some(c=>c.id===d.id&&c.kind==='review')&&d.reason==='missing or stale independent semantic review'))pendingReview=candidate
        }
        gate=pendingReview??await evaluate()
      }
      if(gate.status==='pass'||gate.status==='fail')return gate
      if(!s.task.criteria.some(c=>c.kind==='review'))return advisory&&!checks.length?evaluate():gate
    }
    const criteria=s.task.criteria.filter(c=>c.kind==='review')
    if(!criteria.length)return advisory?evaluate():gate
    const semanticTask={...s.task,criteria}
    const semanticIds=criteria.map(c=>c.id)
    const prompt={task:semanticTask,expectedCriterionIds:semanticIds,missing:gate.details.filter(d=>semanticIds.includes(d.id)),...(host.apiAdvisories?{apiAdvisories:host.apiAdvisories(s)}:{})}
    let correction
    for(let attempt=0;attempt<2;attempt++){
      const result=await child('verification',s,{...prompt,...(correction?{mode:'semantic-correction',correction}: {mode:'semantic'})},verificationSchema)
      if(result.structured.verdict==='blocked'){
        settleReview(result,'blocked',result.structured.detail)
        throw Error('Independent semantic review blocked: '+result.structured.detail)
      }
      const invalid=semanticVerdictError(semanticTask,result.structured,result.observedPaths)
      if(invalid){
        settleReview(result,'rejected',invalid)
        if(attempt)throw Error(invalid)
        correction={reason:invalid,instruction:'Return exactly the expected semantic IDs once each. Independently read every cited file again; do not return build/test/file verdicts or invent observations.'}
        progress('semantic-correction',s.task,invalid)
        continue
      }
      book.recordSemantic(s,result.structured,result.observedPaths,result.fingerprint,result.producer)
      // Rework/blocked are also independently grounded, never trust an
      // inconsistent aggregate or an unverified semantic snapshot.
      const validated=await evaluate()
      settleReview(result,validated.status==='blocked'?'rejected':result.structured.verdict,validated.status==='blocked'?'Semantic evidence not accepted: '+JSON.stringify(validated.details??validated.reasons??[]).slice(0,2500):result.structured.detail)
      if(result.structured.verdict==='blocked')return {...validated,status:'blocked'}
      if(result.structured.verdict==='rework'&&!validated.uncertain&&validated.status==='fail')return {...validated,status:'fail'}
      return validated
    }
    throw Error('semantic verdict contract: correction limit reached')
  }
  return {rememberGreen,diagnose,verify,checkGreen}
}
