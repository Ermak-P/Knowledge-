import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lstatSync, realpathSync } from 'node:fs';

const defaultPython = fileURLToPath(new URL(process.platform === 'win32'
  ? '../.venv/Scripts/python.exe' : '../.venv/bin/python', import.meta.url));

export function settings(config = {}) {
  const { python = defaultPython, timeoutMs = 180000, reviewTimeoutMs = 300000, maintenanceTimeoutMs = 1800000,
    readTimeoutMs=timeoutMs, updateTimeoutMs=maintenanceTimeoutMs, contextTimeoutMs=5000, profileReads=false,
    semanticLearning = true, autoUpdateOnStale = true, confluenceInstance, semanticAnalyzer, semanticMcp=true, semanticMcpTimeoutMs=15000,
    persistentReads=true,readWorkerIdleMs=60000,remoteCheckIntervalMs=900000, evaluationProfile='manual',
    persistentLearning=true,backgroundLearning=true,learningMaxFiles=100,learningBudgetMs=15000,profileLearning=true,learningProvider,learningModel,learningPreemptAll=true } = config ?? {};
  if (typeof python !== 'string' || !isAbsolute(python)) throw Error('Knowledge python must be an absolute executable path');
  for (const [name, value] of Object.entries({ timeoutMs, reviewTimeoutMs, maintenanceTimeoutMs, readTimeoutMs, updateTimeoutMs, contextTimeoutMs, semanticMcpTimeoutMs, readWorkerIdleMs, learningBudgetMs })) {
    if (!Number.isSafeInteger(value) || value < 1000 || value > 1800000) throw Error('Invalid Knowledge ' + name);
  }
  if (semanticAnalyzer !== undefined && (typeof semanticAnalyzer!=='string' || !isAbsolute(semanticAnalyzer) || !semanticAnalyzer.toLowerCase().endsWith('.dll')))
    throw Error('Knowledge semanticAnalyzer must be an absolute trusted external DLL path');
  if(!['manual','full','delta','delta-graph'].includes(evaluationProfile))throw Error('Invalid Knowledge evaluationProfile');
  if(evaluationProfile!=='manual'&&(semanticLearning||autoUpdateOnStale||semanticMcp))throw Error('Knowledge evaluation requires semanticLearning=false, autoUpdateOnStale=false, semanticMcp=false and a pre-initialized snapshot');
  if(!Number.isSafeInteger(learningMaxFiles)||learningMaxFiles<1||learningMaxFiles>10000)throw Error('Invalid Knowledge learningMaxFiles');
  for(const [key,value] of Object.entries({persistentLearning,backgroundLearning,profileLearning,learningPreemptAll}))if(typeof value!=='boolean')throw Error('Invalid Knowledge '+key);
  if((learningProvider!==undefined||learningModel!==undefined)&&![learningProvider,learningModel].every(v=>typeof v==='string'&&v.trim()&&v.length<=256))
    throw Error('Knowledge learningProvider and learningModel must be configured together');
  if(typeof persistentReads!=='boolean')throw Error('Invalid Knowledge persistentReads');
  if(!Number.isSafeInteger(remoteCheckIntervalMs)||remoteCheckIntervalMs<0||remoteCheckIntervalMs>86400000||
    remoteCheckIntervalMs>0&&remoteCheckIntervalMs<1000)throw Error('Invalid Knowledge remoteCheckIntervalMs');
  if (typeof semanticMcp!=='boolean') throw Error('Invalid Knowledge semanticMcp');
  if (typeof profileReads!=='boolean') throw Error('Invalid Knowledge profileReads');
  if (typeof semanticLearning !== 'boolean') throw Error('Invalid Knowledge semanticLearning');
  if (typeof autoUpdateOnStale !== 'boolean') throw Error('Invalid Knowledge autoUpdateOnStale');
  if (confluenceInstance !== undefined && (typeof confluenceInstance !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(confluenceInstance))) throw Error('Invalid Knowledge confluenceInstance');
  return { python, timeoutMs, reviewTimeoutMs, maintenanceTimeoutMs, readTimeoutMs, updateTimeoutMs, contextTimeoutMs, profileReads, semanticLearning, autoUpdateOnStale, confluenceInstance, semanticAnalyzer, semanticMcp, semanticMcpTimeoutMs, persistentReads, readWorkerIdleMs, remoteCheckIntervalMs, evaluationProfile,persistentLearning,backgroundLearning,learningMaxFiles,learningBudgetMs,profileLearning,learningPreemptAll,learningRoute:learningProvider?{provider:learningProvider,model:learningModel}:undefined };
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
export async function invoke(subprocess, config, root, command, payload, callerSignal, extraFlags=[]) {
  const flags = command === 'scan' ? ['--automatic','--max-files','25','--total-files',String(config.learningMaxFiles??100),'--scan-budget-ms',String(config.learningBudgetMs??15000),'--remote-interval-ms',String(config.remoteCheckIntervalMs??0)] :
    command === 'memory-learn' ? ['--native-review'] : command === 'semantic-index' ? ['--semantic-request'] : [];
  return execute(subprocess, config, root, ['knowledge.core.cli',command,'--root',root,...flags,...extraFlags,...(config.profileLearning&&['scan','session-review-sources','session-review-ack','memory-learn'].includes(command)?['--profile-learning']:[])], payload, callerSignal, command==='evaluate'?1000000:65536, true,
    command === 'confluence-collect' && payload?.action === 'register_snapshot' ? 20*1024*1024 : command==='evaluate'?1024*1024:65536,command);
}

export function invokeMaintenance(subprocess, config, root, command, signal, request, forceRepack=false) {
  if (!['manual-init','manual-update','auto-update'].includes(command)) throw Error('Invalid Knowledge maintenance command');
  if (forceRepack && command!=='manual-update') throw Error('Force repack requires manual update');
  return invoke(subprocess, {...config,timeoutMs:command==='auto-update'?config.updateTimeoutMs:config.maintenanceTimeoutMs}, root, command, request, signal, forceRepack?['--force-repack']:[]);
}

export function invokeRead(subprocess, config, root, tool, args, signal, rulesTask) {
  return execute(subprocess, {...config,timeoutMs:config.readTimeoutMs}, root,
    ['knowledge.adapters.dsh.native_read','--root',root,...(config.profileReads?['--profile']:[])],
    {tool,arguments:args,...(rulesTask?{rules_task:rulesTask}:{})}, signal,
    rulesTask?2060000:1000016, false);
}

async function execute(subprocess, config, root, argv, payload, callerSignal, maxBytes, lifecycle, maxInputBytes=65536, command) {
  const input = payload === undefined ? undefined : JSON.stringify(payload);
  if (input && Buffer.byteLength(input, 'utf8') > maxInputBytes) throw Error('Knowledge input too large');
  const timeout = AbortSignal.timeout(config.timeoutMs);
  const signal = AbortSignal.any([callerSignal, timeout]);
  signal.throwIfAborted();
  const start=performance.now();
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
  if(!lifecycle && config.profileReads){
    // Only accept the bounded structured timing record; never log raw stderr.
    try{const m=JSON.parse(handle.collected.stderr.readFrom(0).text.trim());
      if(m.phase==='knowledge-read'){
        const keys=['projection_load','projection_save','projection_logical_digest','snapshot_digest','physical_snapshot_stream','semantic_graph_decode','gate_wait','sqlite_open','sqlite_records','graph_validation','receipt_validation','receipt_ownership',
          'git_snapshot','git_evidence','primary_selection','ranking','assembly','serialization','rules','mcp_transport','mcp_load','mcp_registration'];
        const timings=Object.fromEntries(keys.filter(k=>Number.isFinite(m.timings?.[k]?.ms)&&Number.isSafeInteger(m.timings[k].calls))
          .map(k=>[k,{ms:m.timings[k].ms,calls:m.timings[k].calls}]));
        const elapsedMs=Math.round(performance.now()-start);
        const report={elapsedMs,timings};
        for(const key of ['elapsed_ms','input_bytes','output_bytes'])if(Number.isFinite(m[key]))report[key]=m[key];
        if(Number.isFinite(m.elapsed_ms))report.startupAndTransportMs=Math.max(0,Math.round(elapsedMs-m.elapsed_ms));
        console.error('[knowledge-dsh] Read timings '+JSON.stringify(report));
      }
    }catch{}
  }
  if (stdout.lossy || outcome.signal) throw Error('Incomplete Knowledge result');
  let value;
  try { value = JSON.parse(stdout.text.replace(/^\uFEFF/, '')); } catch {}
  if (outcome.exitCode === 0 && !lifecycle && typeof value?.ok === 'boolean') {
    // Preserve the readonly MCP result contract, including its bounded error text.
    if (!value.ok) throw Error(stdout.text.trim());
    return stdout.text.trim();
  }
  const readReports=['overlay','dictionary','architecture','runtime-knowledge','gaps','evaluate'];
  const commandStates={'engineering-manage':['SAVED'],'test-results':['IMPORTED','EXISTING'],
    'runtime-import':['SAVED','EXISTING'],'semantic-index':['PARTIAL']};
  const admittedState=['SKIPPED','COMPLETED','COMPLETED_WITH_GAPS'].includes(value?.state)
    || commandStates[command]?.includes(value?.state)
    || (readReports.includes(command)&&typeof value?.result==='string');
  if (outcome.exitCode !== 0 || value?.ok !== true || !admittedState) {
    // No raw stdout/stderr or user text in host logs.
    const code = typeof value?.error === 'string' && /^[a-z0-9-]{1,100}$/.test(value.error) ? value.error : 'backend-failed';
    throw Error('Knowledge: ' + code);
  }
  if(value.learning_profile)value.learning_profile.transport_ms=Math.max(0,Math.round(performance.now()-start-value.learning_profile.elapsed_ms));
  return value;
}
