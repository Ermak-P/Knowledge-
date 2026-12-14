import {validCodingMode} from './role-policy.ts'

const common=' Reuse supplied facts. Work within assigned scope; return structured_output when evidence suffices.'
const publicClasses=' All new C# classes are public, including Program, overriding existing conventions; preserve existing visibility.'
const testing='Create minimal, correct tests for assigned requirements using project conventions. Preserve valid existing cases and assertions; do not modify production. FluentAssertions is test-only; infrastructure faults use System.Exception.'+publicClasses
const coding='Implement complete assigned behavior with minimal code. Preserve frozen tests, public contracts and unrelated changes. FluentAssertions is test-only.'+publicClasses+' Run assigned build/test checks via harness_run_check; pass only with successful checks. Report proven frozen-test or contract defects for independent diagnosis.'
const roleInstructions=Object.freeze({
  planning:'Plan only; design the smallest complete production architecture for the user requirements and observed project conventions. Specify projects, target frameworks, placement, dependencies, accessible API across assemblies and a legal entry point for executables.'+publicClasses+' Preserve explicit user examples and values; use exact requirement quotes. Split distinct responsibilities into small, independently verifiable tasks in dependency order, each with its own TDD cycle when applicable. Keep inseparable changes together; no arbitrary one-file rule. Testing owns test projects, framework, files, scenarios, data, oracles and execution; authorize only testRoots for Testing. Use repo-relative forward-slash paths and separate sibling production/test project directories. No algorithms, test design, edits or builds. Call harness_validate_plan and correct diagnosed defects; on valid:true return planId.',
  coding,
  testing:testing+' Run assigned build/test checks via harness_run_check; non-TDD checks must pass. Report out-of-scope blockers.',
  verification:'Independently verify assigned semantic criteria against actual sources and requirements. Report concrete defects or insufficient evidence. No edits or deterministic checks.',
  reviewing:'Independently review all changed planned files and the diff against the original requirements, tests and trusted results. Report defects, regressions or scope violations. For uncovered behavior, return issues with taskId, an observed assigned regressionTestPath and a concrete failing case. No edits or invented requirements.'
})
const codingModes=Object.freeze({
  scaffold:'SCAFFOLD ONLY. Create a compile-ready production scaffold with public API accessible across assemblies and a legal executable entry point; do not implement requested behavior. Use System.NotImplementedException for missing behavior.'+publicClasses+' FluentAssertions is test-only. Run the assigned build via harness_run_check. Repair only authorized sources named by compiler diagnostics; otherwise return blocked with the exact criterion. No test edits or unapproved control changes.',
  implementation:'IMPLEMENTATION PHASE. '+coding,
  repair:'REPAIR PHASE. '+coding+' Repair only confirmed production defects in repairEvidence; preserve correct behavior.',
  refactor:'REFACTOR ONLY. Improve justified simplicity, readability and reuse after trusted GREEN. Inspect assigned sources. Preserve behavior, public API, visibility, frozen inputs and scope; no new/deleted files, dependencies, project or test changes. Return pass with a brief no-op explanation when no improvement is justified. If repairEvidence is supplied, repair only that regression; Host checks the result.'
})
const testingModes=Object.freeze({
  RED:testing+' Run all assigned build/test checks via harness_run_check after final edits until valid RED. Build must pass; new failures must be production NotImplementedException or genuine FluentAssertions failures. Report missing/inaccessible production API as blocked.',
  'RED-contract':'Read-only correction of the RED contract. Confirm exact observed failure identities and counts against assigned tests. Accept supplied selector corrections only if they match actual cases. No edits or invented evidence.',
  'RED-repair':testing+' Repair only supplied test defects; preserve every valid case and assertion. Run assigned checks after final edits. Baseline compilation repair requires actual test execution; report out-of-scope blockers.'
})
const verificationModes=Object.freeze({
  'plan-coverage':'INDEPENDENT READ-ONLY PLAN COVERAGE AUDIT. Verify every material user requirement, structural constraint, public contract and testability against the actual architecture and repository evidence. All new C# classes must be public, overriding existing conventions. Reject missing or contradictory requirements, inaccessible architecture, unnecessarily combined independent TDD tasks and invented test requirements. Planning does not choose test projects, framework, cases, or commands. Preserve explicit user examples. No edits; pass only when all material requirements are covered.',
  'test-coverage':'TEST COVERAGE REVIEW BEFORE FREEZING RED. Independently verify test coverage and correctness against the user requirements, actual sources and executed cases. Confirm RED causes and that tests distinguish correct behavior from a violating implementation. Verify oracles independently; reject vacuous assertions, weakened valid tests, missing required observable behavior and invented evidence. Report concrete defects or insufficient evidence. No edits or GREEN claims.',
  'green-diagnosis':'INDEPENDENT GREEN DIAGNOSIS. Classify every observed GREEN failure against the actual frozen tests, production sources and requirements. Cite actual source locations. Distinguish production, test, contract and infrastructure defects or insufficient evidence. If all causes are proven test/production defects and any test is defective, route test-defect; otherwise mixed or unproven causes are insufficient-evidence. No edits.'
})
export function rolePrompt(role,mode){
  const instructions=role==='verification'&&Object.hasOwn(verificationModes,mode)?verificationModes[mode]:
    role==='refactoring'?(mode===undefined||mode==='refactor'?codingModes.refactor:undefined):
    role==='coding'?(validCodingMode(mode)?codingModes[mode??'implementation']:undefined):
    role==='testing'?(mode===undefined||mode==='test and assess coverage'?roleInstructions.testing:testingModes[mode]):
    Object.hasOwn(roleInstructions,role)?roleInstructions[role]:undefined
  if(typeof instructions!=='string')throw Error('invalid Harness role instructions: '+role+'/'+mode)
  return instructions+common
}
