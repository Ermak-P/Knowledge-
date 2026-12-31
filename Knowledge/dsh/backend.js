import { isAbsolute } from 'node:path';
import { realpathSync } from 'node:fs';

// Only canonical local checkout paths are eligible. Knowledge itself is remote.
export function workspace(ctx, agent) {
  if (!agent?.session || ctx.workingDirectory.host(agent.session)) return;
  const cwd = ctx.workingDirectory.get(agent.session);
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return;
  return realpathSync.native(cwd);
}
