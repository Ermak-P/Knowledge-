// Adapted from harness-dsh/src/dotnet/testing/trx.ts and
// harness-dsh/src/core/testing/red-cause-policy.ts. No Harness imports.
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { isAbsolute, normalize } from 'node:path';

const arr = x => x == null ? [] : Array.isArray(x) ? x : [x];
const parser = new XMLParser({
  ignoreAttributes: false, attributeNamePrefix: '@_', parseAttributeValue: false,
  parseTagValue: false, processEntities: false, removeNSPrefix: true
});
function decoded(value) {
  if (typeof value !== 'string') return '';
  // Decode XML entities exactly once; never expand arbitrary entities.
  return value.replace(/&(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-fA-F]{1,6});/g, entity => {
    const named = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
    if (Object.hasOwn(named, entity)) return named[entity];
    const cp = entity.startsWith('&#x') ? parseInt(entity.slice(3, -1), 16) : Number(entity.slice(2, -1));
    if (cp < 1 || cp > 0x10ffff || cp >= 0xd800 && cp <= 0xdfff) throw Error('Invalid TRX character reference.');
    return String.fromCodePoint(cp);
  }).replace(/\r\n?/g, '\n');
}
function integer(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw Error('Invalid or missing TRX counter.');
  return Number(value);
}
const fatalCounters = ['error', 'timeout', 'aborted', 'inconclusive', 'passedButRunAborted',
  'notRunnable', 'disconnected', 'inProgress', 'pending', 'notExecuted', 'skipped'];
function absoluteSource(value) {
  return typeof value === 'string' && !/[\r\n\0]/.test(value) &&
    /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(value);
}
export function readTrx(xml) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) throw Error('Invalid or unsafe TRX XML.');
  const run = parser.parse(xml).TestRun;
  const summary = run?.ResultSummary;
  const counters = summary?.Counters;
  if (!counters || !['Completed', 'Passed', 'Failed'].includes(summary['@_outcome']))
    throw Error('Missing or incomplete TRX run summary.');
  for (const key of fatalCounters)
    if (counters['@_' + key] !== undefined && integer(counters['@_' + key]) !== 0)
      throw Error('TRX infrastructure/incomplete outcome: ' + key);
  const definitions = new Map();
  for (const d of arr(run.TestDefinitions?.UnitTest)) {
    const m = d.TestMethod;
    const id = d['@_id'], cls = decoded(m?.['@_className']), method = decoded(m?.['@_name']);
    const source = decoded(m?.['@_codeBase'] || d['@_storage']), adapter = decoded(m?.['@_adapterTypeName']);
    if (!id || definitions.has(id) || !cls || !method || !absoluteSource(source) || !adapter)
      throw Error('Missing or ambiguous TRX test definition.');
    definitions.set(id, { method: cls + '.' + method, source, adapter });
  }
  const identities = new Set();
  const rows = arr(run.Results?.UnitTestResult).map(r => {
    const def = definitions.get(r['@_testId']);
    const name = decoded(r['@_testName']), outcome = r['@_outcome'];
    if (!def || !name || !['Passed', 'Failed'].includes(outcome))
      throw Error('TRX contains skipped, incomplete or unidentified test results.');
    const key = JSON.stringify([def.source, def.adapter, def.method, name]);
    if (identities.has(key)) throw Error('Ambiguous duplicate TRX test identity: ' + name);
    identities.add(key);
    return { ...def, name, outcome, message: decoded(r.Output?.ErrorInfo?.Message),
      stack: decoded(r.Output?.ErrorInfo?.StackTrace) };
  });
  const failed = rows.filter(r => r.outcome === 'Failed');
  if (!rows.length || integer(counters['@_total']) !== rows.length ||
      integer(counters['@_executed']) !== rows.length || integer(counters['@_failed']) !== failed.length ||
      integer(counters['@_passed']) !== rows.length - failed.length ||
      summary['@_outcome'] === 'Failed' && !failed.length || summary['@_outcome'] === 'Passed' && failed.length)
    throw Error('TRX has zero tests, incomplete execution or inconsistent counters.');
  // xUnit VSTest v3 emits one Error notification per failing case, even when
  // the test host is healthy. Allow only an exact one-to-one correlation.
  const matched = new Set();
  for (const info of arr(summary.RunInfos?.RunInfo)) {
    if (['Warning', 'Completed', 'Passed', 'Information'].includes(info['@_outcome'])) continue;
    const match = /^\[xUnit\.net \d{2}:\d{2}:\d{2}\.\d{2}\][ \t]+([^\n]+) \[FAIL\]$/.exec(decoded(info.Text).trim());
    const candidates = match ? rows.filter(r => r.name === match[1]) : [];
    const row = candidates[0];
    if (info['@_outcome'] !== 'Error' || info.Message !== undefined || info.Exception !== undefined ||
        info.StackTrace !== undefined || candidates.length !== 1 || row.outcome !== 'Failed' ||
        row.adapter !== 'executor://xunit/VsTestRunner3/netcore/' || !row.message || matched.has(row) ||
        ['error', 'timeout', 'aborted', 'notRunnable', 'disconnected', 'inProgress', 'pending']
          .some(k => counters['@_' + k] !== '0'))
      throw Error('TRX run-level infrastructure error: ' + decoded(info.Text).slice(0, 400));
    matched.add(row);
  }
  return { rows, failed };
}

const assertionTypes = new Set([
  'AssertionException', 'NUnit.Framework.AssertionException', 'XunitException', 'Xunit.Sdk.XunitException',
  'EqualException', 'Xunit.Sdk.EqualException', 'Xunit.Sdk.TrueException', 'Xunit.Sdk.FalseException',
  'AssertFailedException', 'Microsoft.VisualStudio.TestTools.UnitTesting.AssertFailedException',
  'AssertionFailedException', 'FluentAssertions.Execution.AssertionFailedException'
]);
const exceptionPattern = /^\s*((?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*Exception|Exception)\s*:/;
const normalized = p => process.platform === 'win32' ? normalize(p).toLowerCase() : normalize(p);
function locatedIn(frame, files) {
  const path = /\s+in\s+(.+):line\s+\d+\s*$/.exec(frame)?.[1];
  return !!path && isAbsolute(path) && files.some(file => normalized(path) === normalized(file));
}
export function failureCause(row, contract) {
  if (!row.message.trim() || !row.stack.trim() || row.message.length > 20000 || row.stack.length > 40000)
    return 'missing or oversized test diagnostic';
  const frames = row.stack.split('\n').map(s => s.trim()).filter(s => s.startsWith('at '));
  const diagnostic = row.message.replace(/^\s*Test method [^\n]+ threw exception:[ \t]*\n/, '');
  let type = exceptionPattern.exec(diagnostic)?.[1];
  if (type === 'System.Reflection.TargetInvocationException' || type === 'TargetInvocationException') {
    const inner = /--->\s*((?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*Exception)\s*:/.exec(diagnostic);
    if (!inner || !/^\s*--- End of inner exception stack trace ---\s*$/m.test(row.stack) ||
        diagnostic.slice(inner.index + inner[0].length).includes('--->')) return 'unknown reflection wrapper';
    type = inner[1];
  }
  const testIndex = frames.findIndex(f => f.startsWith('at ' + row.method + '(') && locatedIn(f, contract.testFiles));
  if (testIndex < 0) return 'no source-located target test caller';
  if (type === 'NotImplementedException' || type === 'System.NotImplementedException')
    return testIndex > 0 && locatedIn(frames[0], contract.productionFiles) && !locatedIn(frames[0], contract.testFiles)
      ? 'not-implemented' : 'NotImplementedException outside the configured production files';
  if (type && !assertionTypes.has(type)) return 'unexpected exception ' + type;
  // Require a genuine FluentAssertions assertion stack, not a string in the
  // failure message. Require its direct test/async test caller, not setup.
  const fa = frames.findIndex(f => /^at FluentAssertions\.(?:Execution\.|Primitives\.|Specialized\.|Collections\.|Numeric\.|Types\.|AndConstraint)/.test(f));
  return fa >= 0 && fa < testIndex &&
      frames.slice(fa, testIndex).every(f => /^at FluentAssertions\./.test(f))
    ? 'fluent-assertion' : 'not a supported FluentAssertions failure in the target test';
}
