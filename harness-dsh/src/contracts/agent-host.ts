// A logical child id is reserved by the orchestrator before activation.
// Native session identity may differ; an adapter must map it without ambiguity.
export const frozenProposalMode='frozen-test-proposal'

export interface AgentRequest {
  childId: string
  parent: unknown
  parentSessionID?: string
  agentID?: string
  model?: string
  allowedTools?: readonly string[]
  cwd: string
  label: string
  role: string
  signal: AbortSignal
  prompt: string
  outputSchema: Record<string, unknown>
  preset?: string
  reasoningEffort?: string
  maxTokens?: number
}
export interface AgentResult {
  stopReason: string
  structured?: unknown
  detail?: string
}
export interface AgentActivation {
  childId: string
  sessionID?: string
  result: Promise<AgentResult>
  dispose(): Promise<void>
}
export interface AgentHost {
  start(request: AgentRequest): Promise<AgentActivation>
}
