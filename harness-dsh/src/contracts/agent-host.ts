// A logical child id is reserved by the orchestrator before activation.
// Native session identity may differ; an adapter must map it without ambiguity.
export interface AgentRequest {
  childId: string
  parent: unknown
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
}
export interface AgentActivation {
  childId: string
  result: Promise<AgentResult>
  dispose(): Promise<void>
}
export interface AgentHost {
  start(request: AgentRequest): Promise<AgentActivation>
}
