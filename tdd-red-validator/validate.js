import { mkdtempSync, lstatSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTrx, failureCause } from './trx.js';

function tail(handle) {
  return ['stderr', 'stdout'].map(key => handle.collected?.[key]?.readFrom(0)?.text ?? '')
    .filter(Boolean).join('\n').slice(-1800);
}

// Use DSH's managed process range for cancellation and Windows child cleanup.
// argv is never interpreted by a shell. The caller owns the deadline.
async function run(subprocess, root, argv, callerSignal, timeoutMs) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  signal.throwIfAborted();
  const handle = subprocess.spawn({
    argv: ['dotnet', ...argv], cwd: root, signal, graceMs: 2000,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 8192 }, stderr: { maxBytes: 8192 } }
  });
  let result, settled = false;
  try {
    result = await handle.done;
    settled = await handle.waitForExit(AbortSignal.timeout(2000));
  } finally {
    // Don't report a valid RED while a build/test host can still be writing.
    if (!settled) {
      handle.terminate();
      if (!await handle.waitForExit(AbortSignal.timeout(10000)))
        throw Error('dotnet process range did not settle.');
    }
  }
  if (!settled) throw Error('dotnet left running child processes.');
  if (callerSignal?.aborted) throw Error('Cancelled.');
  if (deadline.aborted) throw Error('dotnet timed out.');
  if (result.signal || !Number.isInteger(result.exitCode)) throw Error('dotnet was killed or crashed.');
  return { code: result.exitCode, output: tail(handle) };
}

export async function validateTransition(subprocess, root, contract, signal) {
  const phase = contract.phase;
  const build = await run(subprocess, root, ['build', ...contract.args], signal, contract.timeoutMs);
  if (build.code !== 0) throw Error('Build/restore failed (exit ' + build.code + '). Fix compilation before advancing.\n' + build.output);
  signal?.throwIfAborted();
  const dir = mkdtempSync(join(tmpdir(), 'tdd-red-validator-'));
  try {
    const test = await run(subprocess, root, [
      'test', ...contract.args, '--no-build', '--no-restore',
      '--logger', 'trx;LogFileName=validator.trx', '--results-directory', dir
    ], signal, contract.timeoutMs);
    if (![0, 1].includes(test.code)) throw Error('Unexpected dotnet test exit ' + test.code + '.\n' + test.output);
    // One explicit TFM and one report; no previous/foreign result can satisfy it.
    const reports = readdirSync(dir).filter(name => name.toLowerCase().endsWith('.trx'));
    if (reports.length !== 1 || reports[0] !== 'validator.trx')
      throw Error('Expected one fresh VSTest TRX report.\n' + test.output);
    const path = join(dir, reports[0]), stat = lstatSync(path);
    if (!stat.isFile() || !stat.size || stat.size > 64 * 1024 * 1024) throw Error('Invalid TRX report file.');
    const { rows, failed } = readTrx(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    if (test.code !== (failed.length ? 1 : 0)) throw Error('dotnet test exit code contradicts TRX.');
    const expected = new Set();
    for (const name of contract.expectedTests) {
      const matches = rows.filter(row => row.name === name || row.method === name);
      if (matches.length !== 1 || expected.has(matches[0]))
        throw Error('Target test missing, ambiguous or overlapping: ' + name + '. Use a unique exact TRX display name.');
      expected.add(matches[0]);
    }
    if (phase === 'green') {
      if (failed.length) throw Error('GREEN requires every test to pass; failed: ' + failed.slice(0, 5).map(r => r.name).join(', '));
      return;
    }
    if (!failed.length || failed.length !== expected.size || failed.some(r => !expected.has(r)))
      throw Error('RED requires exactly the expected tests to fail. Actual failures: ' +
        (failed.slice(0, 5).map(r => r.name).join(', ') || 'none'));
    for (const row of failed) {
      const cause = failureCause(row, contract);
      if (!['not-implemented', 'fluent-assertion'].includes(cause))
        throw Error('Invalid RED: ' + row.name + ': ' + cause + '.\n' + row.message.slice(0, 500));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
