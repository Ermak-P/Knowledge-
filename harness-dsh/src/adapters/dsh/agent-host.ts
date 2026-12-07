import type {AgentHost,AgentActivation} from '../../contracts/agent-host.ts'

// Keep the DSH-native activation lifecycle, ownership and structured output.
// No synthetic result, no secondary orchestration, no fallback tools.
interface NativeActivationRequest {
  provider:'spawn';childId:string;parent:unknown;cwd:string;label:string
  delivery:'caller';signal:AbortSignal;maxDepth:1
  prompt:{type:'text';text:string}[]
  outputSchema:Record<string,unknown>
  agentPreset:string|undefined
  agentOptions:{reasoningEffort?:string;maxTokens:number|undefined}
}
export interface DshActivationContext {subagents:{startActivation(request:NativeActivationRequest):Promise<AgentActivation>}}
export function createDshAgentHost(ctx:DshActivationContext): AgentHost {
  return {
    start(request) {
      return ctx.subagents.startActivation({
        provider: 'spawn',
        childId: request.childId,
        parent: request.parent,
        cwd: request.cwd,
        label: request.label,
        delivery: 'caller',
        signal: request.signal,
        maxDepth: 1,
        prompt: [{type: 'text', text: request.prompt}],
        outputSchema: request.outputSchema,
        agentPreset: request.preset,
        agentOptions: {
          ...(request.reasoningEffort === undefined ? {} : {reasoningEffort: request.reasoningEffort}),
          maxTokens: request.maxTokens
        }
      })
    }
  }
}
