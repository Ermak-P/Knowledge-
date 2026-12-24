import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lstatSync, realpathSync } from 'node:fs';

const defaultPython = fileURLToPath(new URL(process.platform === 'win32'
  ? '../.venv/Scripts/python.exe' : '../.venv/bin/python', import.meta.url));

export function settings(config = {}) {
  const { python = defaultPython, timeoutMs = 180000, reviewTimeoutMs = 300000, maintenanceTimeoutMs = 1800000,
    semanticLearning = true, autoUpdateOnStale = true, confluenceInstance } = config ?? {};
  if (typeof python !== 'string' || !isAbsolute(python)) throw Error('Knowledge python must be an absolute executable path');
  for (const [name, value] of Object.entries({ timeoutMs, reviewTimeoutMs, maintenanceTimeoutMs })) {
    if (!Number.isSafeInteger(value) || value < 1000 || value > 1800000) throw Error('Invalid Knowledge ' + name);
  }
  if (typeof semanticLearning !== 'boolean') throw Error('Invalid Knowledge semanticLearning');
  if (typeof autoUpdateOnStale !== 'boolean') throw Error('Invalid Knowledge autoUpdateOnStale');
  if (confluenceInstance !== undefined && (typeof confluenceInstance !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(confluenceInstance))) throw Error('Invalid Knowledge confluenceInstance');
  return { python, timeoutMs, reviewTimeoutMs, maintenanceTimeoutMs, semanticLearning, autoUpdateOnStale, confluenceInstance };
}

export function workspace(ctx, agent, requireStore = true) {
  // Never use the host cwd, another Session's initial cwd or a remote filesystem.
  if (!agent?.session || ctx.workingDirectory.host(agent.session)) return;
  const cwd = ctx.workingDirectory.get(agent.session);
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return;
  const root = realpathSync.native(cwd);
  if (!requireStore) return root;
  const base = join(root, '.knowledge'), db = join(base, 'store.sqlite3');
  try {
    const folder = lstatSync(base), file = lstatSync(db);
    if (!folder.isDirectory() || folder.isSymbolicLink() || !file.isFile() ||
        file.isSymbolicLink() || file.nlink !== 1 || realpathSync.native(base) !== base) return;
    return root;
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
}

// No temporary input files, shell quoting, or provider credentials.
// Managed range covers Python and its Git children on Windows and Linux.
export async function invoke(subprocess, config, root, command, payload, callerSignal) {
  const flags = command === 'scan' ? ['--automatic', '--max-files', '100'] :
    command === 'memory-learn' ? ['--native-review'] : [];
  return execute(subprocess, config, root, ['knowledge.core.cli',command,'--root',root,...flags], payload, callerSignal, 65536, true,
    command === 'confluence-collect' && payload?.action === 'register_snapshot' ? 20*1024*1024 : 65536);
}

export function invokeMaintenance(subprocess, config, root, command, signal, request) {
  if (!['manual-init','manual-update','auto-update'].includes(command)) throw Error('Invalid Knowledge maintenance command');
  return invoke(subprocess, {...config,timeoutMs:config.maintenanceTimeoutMs}, root, command, request, signal);
}

export function invokeRead(subprocess, config, root, tool, args, signal) {
  return execute(subprocess, config, root, ['knowledge.adapters.dsh.native_read','--root',root],
    {tool,arguments:args}, signal, 1000016, false);
}

async function execute(subprocess, config, root, argv, payload, callerSignal, maxBytes, lifecycle, maxInputBytes=65536) {
  const input = payload === undefined ? undefined : JSON.stringify(payload);
  if (input && Buffer.byteLength(input, 'utf8') > maxInputBytes) throw Error('Knowledge input too large');
  const timeout = AbortSignal.timeout(config.timeoutMs);
  const signal = AbortSignal.any([callerSignal, timeout]);
  signal.throwIfAborted();
  const handle = subprocess.spawn({
    argv: [config.python, '-I', '-B', '-X', 'utf8', '-m', ...argv],
    cwd: root, signal, graceMs: 2000,
    stdio: { stdin: input === undefined ? 'ignore' : { data: input },
      stdout: { maxBytes }, stderr: { maxBytes: 4096 } }
  });
  let outcome, settled = false;
  try {
    outcome = await handle.done;
    settled = await handle.waitForExit(AbortSignal.timeout(2000));
  } finally {
    if (!settled) {
      handle.terminate();
      if (!await handle.waitForExit(AbortSignal.timeout(10000))) throw Error('Knowledge process range did not settle');
    }
  }
  if (!settled) throw Error('Knowledge left running child processes');
  if (callerSignal.aborted) throw Error('Knowledge cancelled');
  if (timeout.aborted) throw Error('Knowledge timed out');
  const stdout = handle.collected.stdout.readFrom(0);
  if (stdout.lossy || outcome.signal) throw Error('Incomplete Knowledge result');
  let value;
  try { value = JSON.parse(stdout.text.replace(/^\uFEFF/, '')); } catch {}
  if (outcome.exitCode === 0 && !lifecycle && typeof value?.ok === 'boolean') {
    // Preserve the readonly MCP result contract, including its bounded error text.
    if (!value.ok) throw Error(stdout.text.trim());
    return stdout.text.trim();
  }
  if (outcome.exitCode !== 0 || value?.ok !== true ||
      !['SKIPPED','COMPLETED','COMPLETED_WITH_GAPS'].includes(value.state)) {
    // No raw stdout/stderr or user text in host logs.
    const code = typeof value?.error === 'string' && /^[a-z0-9-]{1,100}$/.test(value.error) ? value.error : 'backend-failed';
    throw Error('Knowledge: ' + code);
  }
  return value;
}
