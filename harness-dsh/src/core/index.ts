// Shared orchestration and role policies. No host SDK imports.
export {runEngineering,EvidenceBook,planSchema,resultSchema,verificationSchema,testingSchema,reviewSchema} from './lifecycle.ts'
export {rolePrompt,testAssertionGuidance} from './role-prompts.ts'
export {handoffJournal,handoffStage} from './handoff-state.ts'

export {mountEngineeringCore} from './engineering.ts'
export {assertEngineeringRuntime,defineTool} from '../contracts/engineering-runtime.ts'
