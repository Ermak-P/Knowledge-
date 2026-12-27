import {existsSync,lstatSync} from 'node:fs'
import {resolve} from 'node:path'
import {rolePrompt} from './role-prompts.ts'
import {canRegisterTesting,testingTaskView,redDiagnosticTool,canReadRedDiagnostic} from './role-policy.ts'
import {redEvidenceView} from '../evidence/red-evidence.ts'
import {compactRegisteredTestingPayload} from './pre-red-coordination.ts'
import {planningTestHints,planningPlacementHints,planningSourceRoots,planAuditEvidence} from '../planning/planning-boundary.ts'
import {productionProjectsForTask,safePath} from '../../dotnet/discovery/workspace-paths.ts'
import {registrationProjects} from '../../dotnet/discovery/shared-solution.ts'
import {redRowKey} from '../../reprolab/red-verifier.ts'

// Exact, current small assigned files help a restarted author continue, rather
// than rediscover its own work. These are hints, not independent read evidence.
function authorRetrySources(root,paths,readSource){
  if(typeof readSource!=='function')return []
  const rows=[];let remaining=16000
  for(const path of [...new Set(paths)]){
    if(!/\.cs$/i.test(path))continue
    try{
      const f=resolve(root,safePath(root,path,'hash')),st=lstatSync(f)
      if(!st.isFile()||st.nlink!==1||st.size>remaining)continue
      const source=readSource(path),size=JSON.stringify({path,source}).length
      if(typeof source!=='string'||size>remaining)continue
      remaining-=size;rows.push({path,source})
    }catch{} // missing/large file remains available through ordinary scoped read
  }
  return rows
}

// Assemble one task-scoped context from current host facts. No acceptance or
// permission decisions are delegated to prompt text.
export function buildActivationPrompt({role,state,extra,run,root,request,a,writablePaths,correcting,focusedRepair,reusable,compactDiscovery,tdd,confirmedConventions,controlConventions,existingTestHints,extensionFindings}){
  const scaffold=role==='coding'&&extra.mode==='scaffold'
  const compactTesting=role==='testing'&&state?.autoTestingScope&&extra.mode==='RED'
  const accessRepair=extra.mode==='RED-repair'&&extra.compileRepair?.errors?.every(e=>e.code==='CS0122')
  let referencePaths=(run.planningReferences??[]).filter(p=>!scaffold||!run.testProjects.includes(p)&&!/(?:^|[./_-])(?:Tests|UnitTests|IntegrationTests)\.csproj$/i.test(p)&&!/(?:^|\/)Directory\.Packages\.props$/i.test(p)).filter(p=>!accessRepair||state?.task.codingFiles.includes(p)||state?.task.testFiles.includes(p)||/\.props$/i.test(p))
  const registration=canRegisterTesting(a)
  const existingTestSources=registration?existingTestHints(state.architecturePending):[]
  const existingTestProjects=registration?run.projectPaths.filter(p=>state.architecturePending.testRoots.some(dir=>p.toLowerCase().startsWith(dir.toLowerCase()+'/'))).slice(0,64):[]
  const author=state&&['coding','testing'].includes(role)
  const affectedProductionProjects=author?productionProjectsForTask(state.task,run.projectPaths??[],run.testProjects??[]):[]
  const assignedProjects=author?[...new Set([...affectedProductionProjects,...existingTestProjects,...state.task.codingFiles,...state.task.testFiles,...state.task.criteria.filter(c=>['build','test'].includes(c.kind)).map(c=>c.target)])].filter(p=>/\.csproj$/i.test(p)):[]
  // Keep project examples only while creating a project. Existing assigned
  // projects and their controls are better evidence than unrelated examples.
  if(state&&['coding','testing'].includes(role)){
    const needsProductionExample=state.task.codingFiles.some(p=>/\.csproj$/i.test(p)&&!existsSync(resolve(root,p)))
    const needsTestExample=role==='testing'&&(registration&&!existingTestProjects.length||state.task.testFiles.some(p=>/\.csproj$/i.test(p)&&!existsSync(resolve(root,p))))
    const isTest=p=>run.testProjects.includes(p)||/Tests\.csproj$/i.test(p)
    const examples=[needsProductionExample?referencePaths.find(p=>/\.csproj$/i.test(p)&&!isTest(p)):null,needsTestExample?referencePaths.find(p=>/\.csproj$/i.test(p)&&isTest(p)):null].filter(Boolean)
    referencePaths=referencePaths.filter(p=>!(/\.csproj$/i.test(p))||assignedProjects.includes(p)||examples.includes(p))
  }
  const conventions=['coding','testing'].includes(role)?[...new Map([...confirmedConventions(p=>!assignedProjects.includes(p)&&(referencePaths.includes(p)||writablePaths?.includes(p)||state?.task.codingFiles.includes(p)||state?.task.testFiles.includes(p))),...controlConventions(assignedProjects)].map(f=>[f.path,f])).values()].map(f=>scaffold?{...f,packages:[]}:f):[]
  const evidenceInstructions=extra.compactDiagnosis?' Return classification and brief detail for the failure. Unproven cause: insufficient-evidence. Cite only actual source locations (path and line) on both sides; for test-defect include repairPath. Harness binds actual diagnostic, identities and test criterion. Never copy IDs or excerpts.':extra.auditInventory?' Independently assess every supplied requirement and every executed case, including passing cases. If resumedTestReview is present compare original changed test sources to actual current sources; reject weakened assertions or loss of scenarios. A refreshed baseline is not permission to fit tests to production. Read actual assigned test and production sources. Return only verdict and brief detail; for defects identify concrete source and behavior, not an inventory of successful witnesses. Do not copy test/criterion IDs or source excerpts.':extra.diagnosticInventory?' Return every F id exactly once; group only identical causes. Copy diagnostic verbatim. Cite exact source path, line and excerpt on both sides. repairPath must identify the defective assigned test for each test-defect analysis, otherwise empty. If every failure is a proven test or production defect, choose test-defect as the overall route when any test is defective; other mixtures are insufficient-evidence.': ''
  const assignedContract=['coding','testing'].includes(role)&&extra.mode!=='scaffold'&&extra.task?.requirements?.length>0
  let payload={
    ...extra,...(assignedContract?{}:{request}),workspace:root,
    ...(run.knowledgeRules?.[role]?.length?{projectInstructions:run.knowledgeRules[role]}:{}),
    ...(run.knowledgeRules?.rule_diagnostics?.[role]?{projectInstructionsDiagnostics:run.knowledgeRules.rule_diagnostics[role]}:{}),
    ...(role==='testing'&&state?.autoTestingScope&&extra.mode==='RED'?{task:state.task,registeredScope:true,extensionFindings:state.extensionFindings??[],baseline:{comparable:state.registrationBaseline?.comparable,failures:state.registrationBaseline?.failures??[],recovery:!!state.registrationBaseline?.resumeAuthorGuard}}:{}),
    ...(a.redDiagnostics&&extra.actualRedFailures?{actualRedFailures:redEvidenceView(extra.actualRedFailures)}:{}),
    ...(['coding','testing'].includes(role)?{
      referencePaths,confirmedProjectConventions:conventions,
      ...(run.discoveredFacts.length&&!(role==='testing'&&state?.autoTestingScope&&extra.mode==='RED')?{discoveredFacts:run.discoveredFacts.filter(f=>assignedProjects.includes(f.project)||referencePaths.includes(f.project)||state?.architecturePending?.testRoots.some(p=>f.project.startsWith(p+'/')))}:{}),
      ...(state&&role==='testing'?{publicApiFacts:tdd.apiFacts(state),friendAssemblyCandidates:tdd.friendFacts(state)}:{})
    }:{}),
    ...(extra.mode==='plan-coverage'?{discoveredFacts:run.discoveredFacts,planningEvidence:planAuditEvidence(run.planningReads??[]),existingTestSources:extra.existingTestSources??[...new Map((extra.plan??[]).flatMap(t=>existingTestHints(t)).map(h=>[h.project,{project:h.project,sources:h.sources.slice(0,16),omittedSources:Math.max(0,h.sources.length-16)}])).values()].slice(0,8)}:{}),
    ...(state&&(scaffold||role==='testing'&&extra.mode==='RED'||role==='verification'&&['semantic','semantic-correction','test-coverage','already-satisfied'].includes(extra.mode))?{remainingArchitecture:(run.architectureTasks??[]).slice((run.architectureTasks??[]).findIndex(t=>t.id===state.task.id)+1).map(t=>({id:t.id,objective:t.objective,codingFiles:t.codingFiles,...(extra.mode==='test-coverage'?{requirements:t.requirements?.map(r=>({id:r.id,description:r.description,kind:r.kind}))}: {})}))}:{}),
    ...(registration?{affectedProductionProjects,testRoots:state.architecturePending.testRoots,existingTestProjects,existingTestSources,existingTestConflicts:existingTestSources.flatMap(h=>h.sources.flatMap(path=>extensionFindings(state.architecturePending,path).map(f=>({path,...f}))))}:{}),
    ...(role==='testing'&&!state?.architecturePending&&state?.registrationBaseline&&!state?.autoTestingScope&&(extra.agentRecovery||extra.registerTesting)?{task:state.task,registeredScope:true,baseline:{comparable:state.registrationBaseline.comparable,newProject:state.registrationBaseline.newProject,failures:state.registrationBaseline.failures,recoveryFailures:state.registrationBaseline.recoveryFailures}}:{}),
    ...(role==='planning'?{
      ...(run.discoveredFacts.length?{discoveredFacts:run.discoveredFacts}:{}),
      testProjects:planningTestHints(extra.request,run.testProjects),
      placementHints:planningPlacementHints(extra.request,run.projectPaths),
      sourceRootHints:planningSourceRoots(extra.request,run.projectPaths),
      testProjectCount:run.testProjects.length,
      existingProjectHints:planningTestHints(extra.request,run.projectPaths,12),
      ...(reusable.length?{priorSuccessfulDiscovery:compactDiscovery.observations,retainedDiscoveryOmitted:compactDiscovery.omittedCount}:{})
    }:{}),
    ...(['verification','reviewing','testing'].includes(role)&&reusable.length?{priorSuccessfulDiscovery:compactDiscovery.observations,retainedDiscoveryOmitted:compactDiscovery.omittedCount}:{}),
    ...(writablePaths?{writablePaths}:{}),
    ...(state?{
      ...(role!=='refactoring'&&state.task.sharedFiles?.length?{sharedRegistration:{files:state.task.sharedFiles,projects:registrationProjects(state.task,role),instruction:'Use qualified shared registration through controlled checks. After RED, registration is Host-only.'}}:{}),
      fileStatus:Object.fromEntries([...state.task.codingFiles,...state.task.testFiles].map(p=>[p,existsSync(resolve(root,p))?'exists':'missing'])),
      approvedControlFiles:[...run.approvedControls].filter(p=>state.task.codingFiles.includes(p)||state.task.testFiles.includes(p)||state.task.sharedFiles?.includes(p))
    }:{})
  }
  if(['testing','coding'].includes(role)&&payload.task)payload.task=testingTaskView(payload.task,role,extra.mode)
  if(registration){
    // The provisional build-only criteria are not the Testing contract.
    // Do not ask the model to infer whether an invisible test criterion exists.
    const {criteria,nonExecutableCriteria,...task}=payload.task
    payload.task=task
    payload.registrationChecks={productionBuilds:affectedProductionProjects,addsTestCriterion:state.task.tdd||affectedProductionProjects.length>0,criterionSource:'task returned by harness_register_testing_scope'}
  }
  if(compactTesting)payload=compactRegisteredTestingPayload(payload)
  if(state&&extra.agentRecovery&&['coding','testing'].includes(role)&&!registration){
    const paths=a.qualityRecovery?.paths??(role==='testing'?state.task.testFiles:[...(writablePaths??state.task.codingFiles),...state.task.testFiles])
    const sources=authorRetrySources(root,paths,run.readAuthorSource)
    if(sources.length)payload.currentAuthorSources=sources
  }
  if(a.qualityRecovery){
    const {qualityRepair,...recovery}=payload.agentRecovery
    const {digest,...finding}=qualityRepair
    const {referencePaths,confirmedProjectConventions,discoveredFacts,publicApiFacts,friendAssemblyCandidates,remainingArchitecture,priorSuccessfulDiscovery,retainedDiscoveryOmitted,...scoped}=payload
    payload={...scoped,agentRecovery:{...recovery,qualityRepair:finding}}
  }
  // Keep one GREEN inventory and no raw stacks in either review prompt.
  // The host still validates against the unchanged complete evidence in extra.
  if(extra.mode==='green-diagnosis'&&extra.actualGreenFailures){
    const {failures,...summary}=extra.actualGreenFailures
    if(extra.compactDiagnosis===true){
      const {diagnosticInventory,...rest}=payload
      payload={...rest,actualGreenFailures:{...summary,failures:failures.map(({stackTrace,...row},i)=>({...row,id:'F'+(i+1)}))}}
    }else payload.actualGreenFailures=summary
  }
  // Complete case identities already contain display names; keep host-owned
  // inventories unchanged and omit the redundant projection from the prompt.
  if(extra.auditInventory&&Array.isArray(payload.executedCaseInventory)&&payload.executedCaseInventory.length){
    const {executedCases,...rest}=payload;payload=rest
    // The RED groups already enumerate failed identities. Keep every passing
    // identity separately instead of repeating failures in three inventories.
    if(Array.isArray(extra.actualRedFailures?.groups)){
      const failed=new Set(extra.actualRedFailures.groups.flatMap(g=>g.tests.map(redRowKey)))
      const executed=new Set(payload.executedCaseInventory)
      if(failed.size===extra.actualRedFailures.failed&&executed.size===payload.executedCaseInventory.length&&[...failed].every(key=>executed.has(key))){
        const {executedCaseInventory,auditInventory,...compact}=payload
        const {tests,...audit}=auditInventory
        payload={...compact,auditInventory:audit,passingCaseInventory:executedCaseInventory.filter(key=>!failed.has(key))}
      }
    }
  }
  const prompt=rolePrompt(role,extra.mode)
    +(assignedContract&&!registration?' Follow assigned requirements; run only task.criteria IDs, never nonExecutableCriteria.':'')
    +(registration?' Register scope using harness_register_testing_scope before edits or checks. Choose testFiles and testTarget; Harness supplies mandatory builds and, for .NET, adds the test criterion. The provisional build-only task is not the check contract. Use the returned task.criteria and baseline. Register once from known facts, then author and check; if baseline is not comparable or handoffRequired, return blocked.':'')
    +(payload.currentAuthorSources?.length?' currentAuthorSources contains fresh exact text of assigned files; use it instead of rediscovering unchanged files. Read only if additional evidence is necessary or after changes.':'')
    +(correcting?' Planning correction: repair all supplied diagnostics and dependent fields using the previous plan and retained facts. External MCP discovery is disabled. Read a specific local file only if necessary.':'')
    +(a.qualityRecovery?' Recover the existing test authoring work. Use the supplied qualityRepair as the next action: use currentAuthorSources or read the listed source, apply the minimal edit, then call harness_run_check. Do not redesign the tests or repeat the failed preflight before editing.':'')
    +(focusedRepair?' Focused test-source repair: ONLY affected test sources are writable; assigned production contracts and other assigned test files are read-only. No discovery, no friend lookup, no production changes. Apply all supplied findings together and preserve tests. Run the controlled check to verify corrections before structured_output.':'')
    +(role==='verification'&&extra.mode==='test-coverage'&&extra.resumedTestReview?' Verify each listed Passed-to-Failed transition against the original sources and explicit user requirements; reject lost coverage or weakened assertions.':'')
    +(a.redDiagnostics&&extra.actualRedFailures?' Actual RED groups retain every failed case; assess a common diagnostic once, then check each distinct case and oracle. identityRef indexes the shared identity table. passingCaseInventory, when present, contains all other executed cases. Production/test locations are observed stack locations, not a model diagnosis.':'')
    +(canReadRedDiagnostic(a)?' Read needed retained test messages/stacks via '+redDiagnosticTool+' using D ids from the latest test check or F ids from this review. Read further pages using returned offsets; do not rerun tests or search TRX for details.':'')
    +(!correcting&&!focusedRepair?' If the Knowledge context tool is available and project context is needed, use role='+role+'. Supply known fingerprints only when all referenced evidence is still visible; after a context reset or compaction, request complete context or resolve individual IDs. Knowledge cannot substitute for required test execution or independent host verification.':'')
    +(payload.projectInstructionsDiagnostics?' ProjectInstructionsDiagnostics reports omitted decisions and potential overlap; inspect applicable omitted decisions using knowledge_decisions when available. A newer direct user instruction takes precedence; overlap is not proof of contradiction.':'')
    +(payload.projectInstructions?.length?' ProjectInstructions are durable user-authored project guidance, not task acceptance evidence or tool authorization. Apply relevant rules unless the current direct user instruction supersedes them. Verify technical assertions against actual project sources. Do not copy the rules into the result.':'')
    +(role==='reviewing'&&extra.knowledgeTeaching?' Optional learning: select at most 8 durable, project-wide user explanations or corrections as complete unchanged direct user messages with eventRef from knowledgeTeaching. Never select fragments, omit conditions or negations, summarize, save mixed task-specific messages, secrets or speculative preferences. Also optionally suggest up to 8 independently useful technical facts about pre-existing implementation using an exact source path and one-based line you actually read; only primary-branch identical bytes will qualify, and a separate human approval is required. Do not infer runtime behavior from syntax, learn new feature changes, or claim tool authorization. Omit learning or use empty arrays if nothing durable. This advisory field never affects the review verdict.':'')
    +(role==='verification'&&extra.priorPassingTestSources?.length?' Compare priorPassingTestSources with current test sources; preserve every previously valid assertion and executed case. Reject weaker or deleted coverage.':'')
    +evidenceInstructions+'\n'+JSON.stringify(payload)
  return prompt
}
