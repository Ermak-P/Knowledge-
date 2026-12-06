// The platform boundary used by the single engineering composition root.
// Agent references are opaque to core apart from their logical id. Sessions
// expose canonical historical events (legacy event vocabulary for evidence).
export interface EngineeringTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: any, call: any): Promise<string>
  render?: (value: any) => string
}
export function defineTool(name,description,parameters,execute,render): EngineeringTool {
  return {name,description,parameters,execute,render}
}
export const engineeringRuntimeMethods=[
  'sessionId','sessionEvents','agentEvents','owns','cwd','isRoot','getAgent',
  'maskTerminal','registerRootRouting','maskRootTools','restrictFrozenProposal',
  'restrictPlanAudit','restrictReadOnly','onSessionEvent','onAgentCreated','guardTool',
  'aroundTool','onAssistantFrame','onToolResult','registerTool','onSessionDisposed',
  'onDispose','runCheck','preflight','startAgent','reasoningEffort',
  'canConcludeTurn','concludeRoot','setWriteAuthorizer'
]
export function assertEngineeringRuntime(runtime){
  for(const name of engineeringRuntimeMethods)if(typeof runtime?.[name]!=='function')throw Error('Missing engineering runtime capability: '+name)
}
