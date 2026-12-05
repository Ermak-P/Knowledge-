// Trusted runner diagnostics only. Never accept a prediction or compare full message text.
// VSTest TRX does not guarantee an exception-type field: require a recognized type
// header for NotImplementedException and a source-located production throw site.
// For FluentAssertions, require an actual assertion frame, not a keyword in the message.
// Unknown/truncated diagnostics are invalid RED; independent coverage review still
// establishes whether the assertion tests the requested behavior.
const exceptionHeader=/^\s*(?:--->\s*)?((?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*Exception)\s*:/;
const assertTypes=new Set(['NUnit.Framework.AssertionException','AssertionException','Xunit.Sdk.XunitException','XunitException','Xunit.Sdk.EqualException','Xunit.Sdk.TrueException','Xunit.Sdk.FalseException','Microsoft.VisualStudio.TestTools.UnitTesting.AssertFailedException','AssertFailedException','FluentAssertions.Execution.AssertionFailedException','AssertionFailedException']);
const normalized=p=>String(p??'').replaceAll('\\','/').toLowerCase();
function locatedIn(frame,paths){
  const location=/\s+in\s+(.+?):line\s+\d+\s*$/.exec(frame)?.[1]
  if(!location)return false
  const full=normalized(location)
  return paths.some(p=>{const path=normalized(p);return full===path||full.endsWith('/'+path)})
}
export function redFailureCause(row,task){
  if(row?.diagnosticTruncated||typeof row?.message!=='string'||typeof row?.stackTrace!=='string')return 'unknown-diagnostic';
  const type=exceptionHeader.exec(row.message)?.[1]
  const frames=row.stackTrace.split(/\r\n|\r|\n/).map(s=>s.trim()).filter(s=>/^at\s+/.test(s))
  if(!frames.length)return 'unknown-diagnostic'
  if(type==='System.NotImplementedException'||type==='NotImplementedException'){
    return locatedIn(frames[0],task.codingFiles??[])&&!locatedIn(frames[0],task.testFiles??[])?'not-implemented':'not-implemented-outside-production'
  }
  if(type&&!assertTypes.has(type))return 'unexpected-exception:'+type
  // A setup/teardown or a custom exception may include assertion text; demand
  // a real FluentAssertions assertion-execution stack frame and a test caller.
  const assertion=frames.some(f=>/^at (?:global::)?FluentAssertions\.(?:Execution\.|Primitives\.|Specialized\.|Collections\.|Numeric\.|Types\.|AndConstraint)/.test(f))
  if(assertion&&frames.some(f=>locatedIn(f,task.testFiles??[])))return 'fluent-assertion'
  return type?'unexpected-exception:'+type:'unknown-diagnostic'
}
export function redCauseIssues(rows,task){
  return rows.map(row=>({name:row.name,method:row.method,cause:redFailureCause(row,task),message:row.message,stackTrace:row.stackTrace})).filter(row=>!['not-implemented','fluent-assertion'].includes(row.cause))
}
