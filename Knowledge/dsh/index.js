import { applyServer } from './server.js';

export const name = 'knowledge-dsh';
export const inject = ['agents','subagents','workingDirectory','systemPrompt','llm','tools','commands'];

export function apply(ctx, config) {
  if (!config?.serverUrl) throw Error('Knowledge: serverUrl is required; configure the shared Knowledge server');
  return applyServer(ctx,config);
}
