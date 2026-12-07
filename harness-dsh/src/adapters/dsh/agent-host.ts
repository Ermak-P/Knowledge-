import type {AgentHost} from '../../contracts/agent-host.ts'

// Keep the DSH-native activation lifecycle, ownership and structured output.
// No synthetic result, no secondary orchestration, no fallback tools.
export function createDshAgentHost(ctx): AgentHost {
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
