// Normalized DSH/OpenCode boundary. Native handles stay opaque except for
// their logical id. Adapter-specific objects must not leak into orchestration.
import type {AgentActivation,AgentRequest} from './agent-host.ts'
import type {CheckCriterion,CheckReceipt,CheckResult,WorkspaceFingerprint,FingerprintComparison,ExecutionTask} from './execution-contract.ts'

export interface AgentHandle {id:string}
export interface SessionHandle {id:string}
export interface SessionEvent {type:string;seq?:number;data?:unknown}
export interface ToolCall<A extends AgentHandle=AgentHandle,Args extends object=Record<string,unknown>> {
  agent:A
  name:string
  arguments:Args
  callId:string
  token?:string
  signal:AbortSignal
  concludeTurn?:()=>void
}
export interface ToolResult {
  isError:boolean
  value?:unknown
  content?:readonly {type:string;text?:string}[]
  error?:{message?:string;info?:{code?:string}}
}
export type Undo=()=>void
export type ToolGuard<A extends AgentHandle=AgentHandle>=(call:ToolCall<A>)=>string|undefined
export type ToolObserver<A extends AgentHandle=AgentHandle>=(call:ToolCall<A>,result:ToolResult)=>void
export type ToolMiddleware<A extends AgentHandle=AgentHandle>=(call:ToolCall<A>,next:()=>Promise<ToolResult>)=>Promise<ToolResult>
export interface EngineeringTool<Args extends object=Record<string,unknown>,A extends AgentHandle=AgentHandle> {
  name:string
  description:string
  parameters:Record<string,unknown>
  execute(args:Args,call:ToolCall<A,Args>):Promise<string>
  render?:(value:unknown)=>string
}
export function defineTool<Args extends object,A extends AgentHandle=AgentHandle>(name:string,description:string,parameters:Record<string,unknown>,execute:(args:Args,call:ToolCall<A,Args>)=>Promise<string>,render?:(value:unknown)=>string):EngineeringTool<Args,A>{
  return {name,description,parameters,execute,...(render?{render}:{})}
}
export interface EngineeringRuntime<A extends AgentHandle=AgentHandle>{
  sessionId(agent:A):string
  sessionEvents(agent:A):SessionEvent[]
  agentEvents(agent:A|undefined):SessionEvent[]
  agentStats?(agent:A|undefined):Record<string,number>|undefined
  agentContext?(agent:A):{tokens?:number;contextWindow?:number}|undefined
  owns(agent:A):boolean
  cwd(agent:A):string|undefined
  isRoot(agent:A):boolean
  getAgent(id:string):A|undefined
  maskTerminal(agent:A):Undo|void
  registerRootRouting(agent:A):Undo|void
  maskRootTools(agent:A):Undo|void
  restrictPlanAudit(agent:A):void|Undo
  restrictReadOnly(agent:A,trustedReads:ReadonlySet<string>,allowCheck?:boolean,allowWrite?:boolean,focused?:boolean,localOnly?:boolean,allowPlan?:boolean,allowTestingScope?:boolean,allowedNames?:((name:string)=>boolean)|null,allowRedDiagnostic?:boolean):void|Undo
  onSessionEvent(fn:(session:SessionHandle,event:SessionEvent)=>void):unknown
  onAgentCreated(fn:(event:{agent:A})=>void):unknown
  guardTool(fn:ToolGuard<A>):unknown
  aroundTool(fn:ToolMiddleware<A>):unknown
  onAssistantFrame(fn:(event:{agent:A;frame:unknown})=>void):unknown
  onToolResult(fn:ToolObserver<A>):unknown
  registerTool<Args extends object>(tool:EngineeringTool<Args,A>,options:{when:(event:{agent:A})=>boolean}):unknown
  onSessionDisposed(fn:(session:SessionHandle)=>void):unknown
  onDispose(fn:()=>void):unknown
  runCheck(agent:A,root:string,criterion:CheckCriterion,fresh:()=>WorkspaceFingerprint,compare:FingerprintComparison,xml:unknown,signal:AbortSignal,timeoutMs?:number,onCleanupFailure?:(error:unknown)=>void,reuse?:CheckReceipt,retainEvidence?:(record:unknown)=>void,recoveryScope?:(elapsedMs:number)=>{signal:AbortSignal;timeoutMs:number}):Promise<CheckResult>
  preflight(agent:A,root:string,signal:AbortSignal,plan?:ExecutionTask[]):Promise<unknown>
  confirmWorkspaceChange?(call:ToolCall<A>,reason:string,signal:AbortSignal):Promise<'allowed-once'|'rejected'|'cancelled'|'unavailable'>
  knowledgeNative?(agent:A):boolean
  knowledgeDiscovery?(agent:A,root:string,python:string,signal:AbortSignal,timeoutMs:number,options?:{when:'before'|'after',payload?:unknown}):Promise<any>
  startAgent(request:AgentRequest):Promise<AgentActivation>
  reasoningEffort(agent:A,mode:string,signal:AbortSignal):Promise<string|undefined>
  canConcludeTurn(call:ToolCall<A>):boolean
  concludeRoot(call:ToolCall<A>,status:string|undefined,enabled?:boolean):string
  setWriteAuthorizer(fn:(agent:A,args:Record<string,unknown>)=>void):unknown
}
export const engineeringRuntimeMethods=[
  'sessionId','sessionEvents','agentEvents','owns','cwd','isRoot','getAgent',
  'maskTerminal','registerRootRouting','maskRootTools',
  'restrictPlanAudit','restrictReadOnly','onSessionEvent','onAgentCreated','guardTool',
  'aroundTool','onAssistantFrame','onToolResult','registerTool','onSessionDisposed',
  'onDispose','runCheck','preflight','startAgent','reasoningEffort',
  'canConcludeTurn','concludeRoot','setWriteAuthorizer'
] as const satisfies readonly (keyof EngineeringRuntime)[]
type AssertNever<T extends never>=T
export type RuntimeCapabilityCoverage=AssertNever<Exclude<keyof EngineeringRuntime,typeof engineeringRuntimeMethods[number]|'agentStats'|'agentContext'|'knowledgeDiscovery'|'knowledgeNative'|'confirmWorkspaceChange'>>
export function assertEngineeringRuntime(runtime:unknown):asserts runtime is EngineeringRuntime{
  for(const name of engineeringRuntimeMethods)if(typeof (runtime as Record<string,unknown>|null|undefined)?.[name]!=='function')throw Error('Missing engineering runtime capability: '+name)
}
