import {existsSync} from 'node:fs'
import {resolve} from 'node:path'
import {rolePrompt,testAssertionGuidance,extensionReviewGuidance} from './role-prompts.ts'
import {canRegisterTesting,testingTaskView} from './role-policy.ts'
import {frozenProposalMode} from '../testing/repair-proposal.ts'
import {redEvidenceView} from '../evidence/red-evidence.ts'
import {compactRegisteredTestingPayload} from './pre-red-coordination.ts'
import {planningTestHints,planningPlacementHints,planningSourceRoots,planAuditEvidence} from '../planning/planning-boundary.ts'
import {productionProjectsForTask} from '../../dotnet/discovery/workspace-paths.ts'
import {registrationProjects} from '../../dotnet/discovery/shared-solution.ts'

// Assemble one task-scoped context from current host facts. No acceptance or
// permission decisions are delegated to prompt text.
export function buildActivationPrompt({role,state,extra,run,root,request,a,writablePaths,correcting,focusedRepair,reusable,compactDiscovery,tdd,confirmedConventions,controlConventions,existingTestHints,extensionFindings}){
  const scaffold=role==='coding'&&extra.mode==='scaffold'
  const accessRepair=extra.mode==='RED-repair'&&extra.compileRepair?.errors?.every(e=>e.code==='CS0122')
  const referencePaths=(run.planningReferences??[]).filter(p=>!scaffold||!run.testProjects.includes(p)&&!/(?:^|[./_-])(?:Tests|UnitTests|IntegrationTests)\.csproj$/i.test(p)&&!/(?:^|\/)Directory\.Packages\.props$/i.test(p)).filter(p=>!accessRepair||state?.task.codingFiles.includes(p)||state?.task.testFiles.includes(p)||/\.props$/i.test(p))
  const assignedProjects=state?[...new Set([...state.task.codingFiles,...state.task.testFiles,...state.task.criteria.filter(c=>['build','test'].includes(c.kind)).map(c=>c.target)])].filter(p=>/\.csproj$/i.test(p)):[]
  const conventions=extra.mode!==frozenProposalMode&&['coding','testing'].includes(role)?[...new Map([...confirmedConventions(p=>referencePaths.includes(p)||assignedProjects.includes(p)||writablePaths?.includes(p)||state?.task.codingFiles.includes(p)||state?.task.testFiles.includes(p)),...controlConventions(assignedProjects)].map(f=>[f.path,f])).values()].map(f=>scaffold?{...f,packages:[]}:f):[]
  const evidenceInstructions=extra.compactDiagnosis?' Return classification and brief detail for the entire failure inventory. Mixed/unproven causes: insufficient-evidence. Cite only actual source locations (path and line) on both sides; for test-defect include repairPath. Harness binds actual diagnostic, identities and test criterion. Never copy IDs or excerpts. Trace actual input/output including prompt concatenation, parsing and exceptions; do not invent framework semantics.':extra.auditInventory?' Independently assess every supplied requirement and every executed case, including passing cases. If resumedTestReview is present compare original changed test sources to actual current sources; reject weakened assertions or loss of scenarios. A refreshed baseline is not permission to fit tests to production. Read actual assigned test and production sources. Reason through correct and violating implementations and actual failure causes. Return only verdict and brief detail; for defects identify concrete source and behavior, not an inventory of successful witnesses. Do not copy test/criterion IDs or source excerpts.':extra.diagnosticInventory?' Return every F id exactly once; group only identical causes. Copy diagnostic verbatim. Cite exact source path, line and excerpt on both sides. repairPath must identify the defective assigned test for test-defect, otherwise empty.': ''
  const assignedContract=['coding','testing'].includes(role)&&!['scaffold',frozenProposalMode].includes(extra.mode)&&extra.task?.requirements?.length>0
  const registration=canRegisterTesting(a)
  const existingTestSources=registration?existingTestHints(state.architecturePending):[]
  let payload=extra.mode===frozenProposalMode?extra:{
    ...extra,...(assignedContract?{}:{request}),workspace:root,
    ...(role==='testing'&&state?.autoTestingScope&&extra.mode==='RED'?{task:state.task,registeredScope:true,extensionFindings:state.extensionFindings??[],baseline:{comparable:state.registrationBaseline?.comparable,failures:state.registrationBaseline?.failures??[],recovery:!!state.registrationBaseline?.resumeAuthorGuard}}:{}),
    ...(a.redDiagnostics?{actualRedFailures:redEvidenceView(extra.actualRedFailures)}:{}),
    ...(['coding','testing'].includes(role)?{
      referencePaths,confirmedProjectConventions:conventions,
      ...(run.discoveredFacts.length&&!(role==='testing'&&state?.autoTestingScope&&extra.mode==='RED')?{discoveredFacts:run.discoveredFacts.filter(f=>assignedProjects.includes(f.project)||referencePaths.includes(f.project)||state?.architecturePending?.testRoots.some(p=>f.project.startsWith(p+'/')))}:{}),
      ...(state&&role==='testing'?{publicApiFacts:tdd.apiFacts(state),friendAssemblyCandidates:tdd.friendFacts(state)}:{})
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
    ...(writablePaths?{writablePaths}:{}),
    ...(state?{
      ...(role!=='refactoring'&&state.task.sharedFiles?.length?{sharedRegistration:{files:state.task.sharedFiles,projects:registrationProjects(state.task,role),instruction:'Create assigned projects, then call the controlled check to request registration. Before the first frozen RED, an exact additive edit can resolve ambiguous registration. After RED, Harness alone can register projects using established solution mappings.'}}:{}),
      fileStatus:Object.fromEntries([...state.task.codingFiles,...state.task.testFiles].map(p=>[p,existsSync(resolve(root,p))?'exists':'missing'])),
      approvedControlFiles:[...run.approvedControls].filter(p=>state.task.codingFiles.includes(p)||state.task.testFiles.includes(p)||state.task.sharedFiles?.includes(p))
    }:{})
  }
  if(role==='testing'&&payload.task&&extra.mode!==frozenProposalMode)payload.task=testingTaskView(payload.task)
  if(role==='testing'&&state?.autoTestingScope&&extra.mode==='RED')payload=compactRegisteredTestingPayload(payload)
  const prompt=(role==='testing'&&extra.mode==='RED'?('TESTING ONLY — write tests, never implement production. '+(canRegisterTesting(a)?'Register test scope first. ':'Scope is registered by Harness. Do not register again. ')+ 'Existing scaffold stubs (NotImplementedException) and missing behavior/registration are intentional. Treat the user request as the behavior to TEST, not work to implement. If a new test project is assigned, create its approved csproj first. Read assigned tests and necessary API; preserve all original cases and assertions except confirmed conflicting expectations. Keep previously supported behavior in legacy assertions; test newly added behavior in separate cases instead of adding the new expected values to old regression tests. Fix test setup and oracle defects. Run each assigned build/test check after edits. Build must pass, RED must contain only genuine missing production behavior (NotImplementedException or FluentAssertions). Return blocked for missing/inaccessible API; never edit production. Return only verdict/detail. '+testAssertionGuidance+' ' +extensionReviewGuidance):rolePrompt(role,extra.mode))
    +(assignedContract?' Follow the assigned task requirements, acceptance criteria and scope.':'')
    +(canRegisterTesting(a)?' FIRST register your own execution scope using harness_register_testing_scope. Choose exact testFiles, testTarget and affected production buildTargets (Harness supplies NUnit and includes a verified new test project automatically). Reuse existingTestSources when relevant. Host adds confirmed conflicting legacy test sources and returns extensionFindings; fix them without removing cases. If an additional host-confirmed conflict is found, request a scope expansion with the same project and build targets before RED. Do not invent or recreate projects from the approved testRoots and existing Scaffold. Before the tool succeeds, no edit, build or test is permitted. On rejection correct only your selection in this same activation. On success use the returned actual task, criteria, shared registration and baseline; do not return a preparation-only structured output. Continue writing and executing tests now. If the baseline is not comparable or a check reports handoffRequired for a missing planned production type, return blocked immediately with its diagnostic so Harness can route repair. Never attempt production writes. Never regenerate the architecture.':'')
    +(role==='testing'&&a.authorChecks?' Self-review all required behavior and each parameter case. Fix defects before handoff. Return only verdict and brief detail; no coverage table or runner inventory.':'')
    +(correcting?' Planning correction: repair all supplied diagnostics and dependent fields using the previous plan and retained facts. External MCP discovery is disabled. Read a specific local file only if necessary.':'')
    +(focusedRepair?' Focused test-source repair: ONLY affected test sources are writable; assigned production contracts and other assigned test files are read-only. No discovery, no friend lookup, no production changes. Apply all supplied findings together and preserve tests. Run the controlled check to verify corrections before structured_output.':'')
    +(role==='verification'&&extra.mode==='test-coverage'&&extra.resumedTestReview?' Compare original changed test sources with current sources. For each listed Passed-to-Failed transition verify the exact method change follows an explicit user requirement, not an accidental regression; prefer separate new cases while preserving legacy expectations. Reject removed scenarios, weakened assertions or invented behavior; independently assess every executed case.':'')
    +(a.redDiagnostics?' Actual RED groups retain every failed case. identityRef indexes the shared identity table. Production/test locations are observed stack locations, not a model diagnosis. If needed, call harness_read_red_diagnostic with a case F id to inspect its original runner stack. Do not request all stacks routinely.':'')
    +evidenceInstructions+'\n'+JSON.stringify(payload)
  return prompt
}
