// Compile-time tests: these failures must not disappear as contracts evolve.
import {defineTool,assertEngineeringRuntime} from '../src/contracts/engineering-runtime.ts'
import type {EngineeringRuntime,ToolCall,ToolResult} from '../src/contracts/engineering-runtime.ts'
import {createCheckReceipt} from '../src/contracts/execution-contract.ts'
import type {CheckResult,WorkspaceFingerprint} from '../src/contracts/execution-contract.ts'
declare const runtime: EngineeringRuntime
declare const call: ToolCall<{id:string},{criterion_id:string}>
const tool=defineTool('check','Run assigned check',{},async (args:{criterion_id:string},exec)=>args.criterion_id+exec.agent.id)
void tool.execute(call.arguments,call)
// @ts-expect-error Missing required tool argument.
void tool.execute({},call)
// @ts-expect-error Tool result must be serialized as a string.
defineTool('bad','bad',{},async()=>({ok:true}))
// @ts-expect-error Tool call does not permit a numeric identity.
const invalid: ToolCall={agent:{id:42},callId:'x',name:'check',arguments:{},signal:new AbortController().signal}
// @ts-expect-error An unavailable snapshot cannot advertise a tree.
const badFingerprint: WorkspaceFingerprint={available:false,tree:'stale'}
// @ts-expect-error Runner outcome is not an arbitrary model verdict.
const badResult: CheckResult={kind:'test',outcome:'completed',fingerprint:{available:true,tree:'x'}}
const receipt=createCheckReceipt({kind:'build',target:'App.csproj'},{kind:'build',outcome:'pass',fingerprint:{available:true,tree:'verified'}})
// @ts-expect-error A possibly absent receipt cannot be used unconditionally.
receipt.value
const middleware=async (_call:ToolCall,next:()=>Promise<ToolResult>)=>next()
runtime.aroundTool(middleware)
// @ts-expect-error Guard must return denial text or undefined, not boolean.
runtime.guardTool(()=>true)
declare const untrusted:unknown
assertEngineeringRuntime(untrusted)
untrusted.sessionId({id:'root'})

// Core stage selection and result inventory are strictly typed at their boundary.
import {activationPhase} from '../src/core/orchestration/activation-phase.ts'
import {preservesTestInventory,mergeTestInventory} from '../src/core/testing/test-result-inventory.ts'
activationPhase('testing',{mode:'RED-repair',compileRepair:{}})
preservesTestInventory(['A','A'],['A'])
mergeTestInventory(['A'],[{name:'B'}])
// @ts-expect-error Stage mode must be text.
activationPhase('testing',{mode:42})
// @ts-expect-error Test identities must be strings.
preservesTestInventory([42],['A'])
// @ts-expect-error An inventory row must carry its identity.
mergeTestInventory(['A'],[{}])
