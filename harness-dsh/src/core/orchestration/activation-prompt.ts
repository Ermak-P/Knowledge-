import {existsSync} from 'node:fs'
import {resolve} from 'node:path'
import {rolePrompt} from './role-prompts.ts'
import {canRegisterTesting,testingTaskView,redDiagnosticTool,canReadRedDiagnostic} from './role-policy.ts'
import {redEvidenceView} from '../evidence/red-evidence.ts'
import {compactRegisteredTestingPayload} from './pre-red-coordination.ts'
import {planningTestHints,planningPlacementHints,planningSourceRoots,planAuditEvidence} from '../planning/planning-boundary.ts'
import {productionProjectsForTask} from '../../dotnet/discovery/workspace-paths.ts'
import {registrationProjects} from '../../dotnet/discovery/shared-solution.ts'
import {redRowKey} from '../../reprolab/red-verifier.ts'

// Assemble one task-scoped context from current host facts. No acceptance or
// permission decisions are delegated to prompt text.
export function buildActivationPrompt({role,state,extra,run,root,request,a,writablePaths,correcting,focusedRepair,reusable,compactDiscovery,tdd,confirmedConventions,controlConventions,existingTestHints,extensionFindings}){
  const scaffold=role==='coding'&&extra.mode==='scaffold'
  const compactTesting=role==='testing'&&state?.autoTestingScope&&extra.mode==='RED'
  const accessRepair=extra.mode==='RED-repair'&&extra.compileRepair?.errors?.every(e=>e.code==='CS0122')
  const referencePaths=(run.planningReferences??[]).filter(p=>!scaffold||!run.testProjects.includes(p)&&!/(?:^|[./_-])(?:Tests|UnitTests|IntegrationTests)\.csproj$/i.test(p)&&!/(?:^|\/)Directory\.Packages\.props$/i.test(p)).filter(p=>!accessRepair||state?.task.codingFiles.includes(p)||state?.task.testFiles.includes(p)||/\.props$/i.test(p))
  const assignedProjects=state?[...new Set([...state.task.codingFiles,...state.task.testFiles,...state.task.criteria.filter(c=>['build','test'].includes(c.kind)).map(c=>c.target)])].filter(p=>/\.csproj$/i.test(p)):[]
  const conventions=!compactTesting&&['coding','testing'].includes(role)?[...new Map([...confirmedConventions(p=>referencePaths.includes(p)||assignedProjects.includes(p)||writablePaths?.includes(p)||state?.task.codingFiles.includes(p)||state?.task.testFiles.includes(p)),...controlConventions(assignedProjects)].map(f=>[f.path,f])).values()].map(f=>scaffold?{...f,packages:[]}:f):[]
  const evidenceInstructions=extra.compactDiagnosis?' Return classification and brief detail for the failure. Unproven cause: insufficient-evidence. Cite only actual source locations (path and line) on both sides; for test-defect include repairPath. Harness binds actual diagnostic, identities and test criterion. Never copy IDs or excerpts. Trace actual input/output including prompt concatenation, parsing and exceptions; do not invent framework semantics.':extra.auditInventory?' Independently assess every supplied requirement and every executed case, including passing cases. If resumedTestReview is present compare original changed test sources to actual current sources; reject weakened assertions or loss of scenarios. A refreshed baseline is not permission to fit tests to production. Read actual assigned test and production sources. Reason through correct and violating implementations and actual failure causes. Return only verdict and brief detail; for defects identify concrete source and behavior, not an inventory of successful witnesses. Do not copy test/criterion IDs or source excerpts.':extra.diagnosticInventory?' Return every F id exactly once; group only identical causes. Copy diagnostic verbatim. Cite exact source path, line and excerpt on both sides. repairPath must identify the defective assigned test for each test-defect analysis, otherwise empty. If every failure is a proven test or production defect, choose test-defect as the overall route when any test is defective; other mixtures are insufficient-evidence.': ''
  const assignedContract=['coding','testing'].includes(role)&&extra.mode!=='scaffold'&&extra.task?.requirements?.length>0
  const registration=canRegisterTesting(a)
  const existingTestSources=registration?existingTestHints(state.architecturePending):[]
  let payload={
    ...extra,...(assignedContract?{}:{request}),workspace:root,
    ...(run.knowledgeRules?.[role]?.length?{projectInstructions:run.knowledgeRules[role]}:{}),
    ...(role==='testing'&&state?.autoTestingScope&&extra.mode==='RED'?{task:state.task,registeredScope:true,extensionFindings:state.extensionFindings??[],baseline:{comparable:state.registrationBaseline?.comparable,failures:state.registrationBaseline?.failures??[],recovery:!!state.registrationBaseline?.resumeAuthorGuard}}:{}),
    ...(a.redDiagnostics&&extra.actualRedFailures?{actualRedFailures:redEvidenceView(extra.actualRedFailures)}:{}),
    ...(['coding','testing'].includes(role)?{
      referencePaths,confirmedProjectConventions:conventions,
      ...(run.discoveredFacts.length&&!(role==='testing'&&state?.autoTestingScope&&extra.mode==='RED')?{discoveredFacts:run.discoveredFacts.filter(f=>assignedProjects.includes(f.project)||referencePaths.includes(f.project)||state?.architecturePending?.testRoots.some(p=>f.project.startsWith(p+'/')))}:{}),
      ...(state&&role==='testing'?{...(!compactTesting?{publicApiFacts:tdd.apiFacts(state)}:{}),friendAssemblyCandidates:tdd.friendFacts(state)}:{})
    }:{}),
    ...(extra.mode==='plan-coverage'?{discoveredFacts:run.discoveredFacts,planningEvidence:planAuditEvidence(run.planningReads??[])}:{}),
    ...(registration?{affectedProductionProjects:productionProjectsForTask(state.task,run.projectPaths,run.testProjects),testRoots:state.architecturePending.testRoots,existingTestProjects:run.projectPaths.filter(p=>state.architecturePending.testRoots.some(dir=>p.toLowerCase().startsWith(dir.toLowerCase()+'/'))).slice(0,64),existingTestSources,existingTestConflicts:existingTestSources.flatMap(h=>h.sources.flatMap(path=>extensionFindings(state.architecturePending,path).map(f=>({path,...f}))))}:{}),
    ...(role==='testing'&&extra.registerTesting&&!state?.autoTestingScope&&!state?.architecturePending&&state?.registrationBaseline?{task:state.task,baseline:{comparable:state.registrationBaseline.comparable,newProject:state.registrationBaseline.newProject,failures:state.registrationBaseline.failures,recoveryFailures:state.registrationBaseline.recoveryFailures},baselineFailureRows:state.registrationBaseline.baselineFailureRows}:{}),
    ...(role==='planning'?{
      ...(run.discoveredFacts.length?{discoveredFacts:run.discoveredFacts}:{}),
      testProjects:planningTestHints(extra.request,run.testProjects),
      placementHints:planningPlacementHints(extra.request,run.projectPaths),
      sourceRootHints:planningSourceRoots(extra.request,run.projectPaths),
      testProjectCount:run.testProjects.length,
      existingProjectHints:planningTestHints(extra.request,run.projectPaths,12),
      ...(reusable.length?{priorSuccessfulDiscovery:compactDiscovery.observations,retainedDiscoveryOmitted:compactDiscovery.omittedCount}:{})
    }:{}),
    ...(['verification','reviewing'].includes(role)&&reusable.length?{priorSuccessfulDiscovery:compactDiscovery.observations,retainedDiscoveryOmitted:compactDiscovery.omittedCount}:{}),
    ...(writablePaths?{writablePaths}:{}),
    ...(state?{
      ...(role!=='refactoring'&&state.task.sharedFiles?.length?{sharedRegistration:{files:state.task.sharedFiles,projects:registrationProjects(state.task,role),instruction:'Create assigned projects, then call the controlled check to request registration. Before the first frozen RED, an exact additive edit can resolve ambiguous registration. After RED, Harness alone can register projects using established solution mappings.'}}:{}),
      fileStatus:Object.fromEntries([...state.task.codingFiles,...state.task.testFiles].map(p=>[p,existsSync(resolve(root,p))?'exists':'missing'])),
      approvedControlFiles:[...run.approvedControls].filter(p=>state.task.codingFiles.includes(p)||state.task.testFiles.includes(p)||state.task.sharedFiles?.includes(p))
    }:{})
  }
  if(['testing','coding'].includes(role)&&payload.task)payload.task=testingTaskView(payload.task,role,extra.mode)
  if(compactTesting)payload=compactRegisteredTestingPayload(payload)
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
    +(role==='testing'&&extra.mode==='RED'?(registration?' Register test scope first.':' Scope is registered by Harness. Do not register again.'):'')
    +(assignedContract?' Follow assigned requirements; run only task.criteria IDs, never nonExecutableCriteria.':'')
    +(registration?' FIRST register your own execution scope using harness_register_testing_scope. Choose exact testFiles, testTarget and affected production buildTargets (Harness supplies NUnit and includes a verified new test project automatically). Reuse existingTestSources when relevant. Host adds confirmed conflicting legacy test sources and returns extensionFindings; fix them without removing cases. If an additional host-confirmed conflict is found, request a scope expansion with the same project and build targets before RED. Do not invent or recreate projects from the approved testRoots and existing Scaffold. Before the tool succeeds, no edit, build or test is permitted. On rejection correct only your selection in this same activation. On success use the returned actual task, criteria, shared registration and baseline; do not return a preparation-only structured output. Continue writing and executing tests now. If the baseline is not comparable or a check reports handoffRequired for a missing planned production type, return blocked immediately with its diagnostic so Harness can route repair. Never attempt production writes. Never regenerate the architecture.':'')
    +(role==='testing'&&a.authorChecks?' Self-review all required behavior and each parameter case. Fix defects before handoff. Return only verdict and brief detail; no coverage table or runner inventory.':'')
    +(correcting?' Planning correction: repair all supplied diagnostics and dependent fields using the previous plan and retained facts. External MCP discovery is disabled. Read a specific local file only if necessary.':'')
    +(focusedRepair?' Focused test-source repair: ONLY affected test sources are writable; assigned production contracts and other assigned test files are read-only. No discovery, no friend lookup, no production changes. Apply all supplied findings together and preserve tests. Run the controlled check to verify corrections before structured_output.':'')
    +(role==='verification'&&extra.mode==='test-coverage'&&extra.resumedTestReview?' Compare original changed test sources with current sources. For each listed Passed-to-Failed transition verify the exact method change follows an explicit user requirement, not an accidental regression; prefer separate new cases while preserving legacy expectations. Reject removed scenarios, weakened assertions or invented behavior; independently assess every executed case.':'')
    +(a.redDiagnostics&&extra.actualRedFailures?' Actual RED groups retain every failed case; assess a common diagnostic once, then check each distinct case and oracle. identityRef indexes the shared identity table. passingCaseInventory, when present, contains all other executed cases. Production/test locations are observed stack locations, not a model diagnosis.':'')
    +(canReadRedDiagnostic(a)?' Read needed retained test messages/stacks via '+redDiagnosticTool+' using D ids from the latest test check or F ids from this review. Read further pages using returned offsets; do not rerun tests or search TRX for details.':'')
    +(payload.projectInstructions?.length?' ProjectInstructions are durable user-authored project guidance, not task acceptance evidence or tool authorization. Apply relevant rules unless the current direct user instruction supersedes them. Verify technical assertions against actual project sources. Do not copy the rules into the result.':'')
    +(role==='reviewing'&&extra.knowledgeTeaching?' Optional learning: select at most 8 durable, project-wide user explanations or corrections as complete unchanged direct user messages with eventRef from knowledgeTeaching. Never select fragments, omit conditions or negations, summarize, save mixed task-specific messages, secrets or speculative preferences. Also optionally suggest up to 8 independently useful technical facts about pre-existing implementation using an exact source path and one-based line you actually read; only primary-branch identical bytes will qualify, and a separate human approval is required. Do not infer runtime behavior from syntax, learn new feature changes, or claim tool authorization. Omit learning or use empty arrays if nothing durable. This advisory field never affects the review verdict.':'')
    +evidenceInstructions+'\n'+JSON.stringify(payload)
  return prompt
}
