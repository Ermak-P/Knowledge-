// Trusted runner diagnostics only. Never accept a prediction or compare full message text.
// VSTest TRX does not guarantee an exception-type field: require a recognized type
// header for NotImplementedException and a source-located production throw site.
// For FluentAssertions, require an actual assertion frame, not a keyword in the message.
// Unknown/truncated diagnostics are invalid RED; independent coverage review still
// establishes whether the assertion tests the requested behavior.
import {assertionOwner} from './test-assertion-boundary.ts'
const exceptionHeader=/^\s*(?:--->\s*)?((?:[A-Za-z_]\w*\.)*(?:[A-Za-z_]\w*)?Exception)\s*:/;
const assertTypes=new Set(['NUnit.Framework.AssertionException','AssertionException','Xunit.Sdk.XunitException','XunitException','Xunit.Sdk.EqualException','Xunit.Sdk.TrueException','Xunit.Sdk.FalseException','Microsoft.VisualStudio.TestTools.UnitTesting.AssertFailedException','AssertFailedException','FluentAssertions.Execution.AssertionFailedException','AssertionFailedException']);
const normalized=p=>String(p??'').replaceAll('\\','/').toLowerCase();
function locatedIn(frame,paths){
  const location=/\s+in\s+(.+?):line\s+\d+\s*$/.exec(frame)?.[1]
  if(!location)return false
  const full=normalized(location)
  return paths.some(p=>{const path=normalized(p);return full===path||full.endsWith('/'+path)})
}
export function redFailureCause(row,task,readSource){
  if(row?.diagnosticTruncated||typeof row?.message!=='string'||typeof row?.stackTrace!=='string')return 'unknown-diagnostic';
  // MSTest wraps the CLR diagnostic in a runner-owned, single-line header.
  // Do not search arbitrary message text for an exception name.
  const diagnostic=row.message.replace(/^\s*Test method [^\r\n]+ threw exception:[ \t]*(?:\r\n|\n|\r)/,'')
  let type=exceptionHeader.exec(diagnostic)?.[1]
  // Reflection invocation is transparent only when a genuine inner exception
  // header and its stack boundary are present. Never unwrap arbitrary failures.
  if(type==='System.Reflection.TargetInvocationException'||type==='TargetInvocationException'){
    const inner=/(?:^|[\r\n]|[ \t])--->\s*((?:[A-Za-z_]\w*\.)*(?:[A-Za-z_]\w*)?Exception)\s*:/.exec(diagnostic)
    if(!inner||!/^\s*--- End of inner exception stack trace ---\s*$/m.test(row.stackTrace))return 'unexpected-exception:'+type
    type=inner[1]
    // Only the single, recognized wrapper is supported; ambiguous chains
    // remain invalid rather than attributing an unrelated throw to production.
    if(/--->\s*(?:[A-Za-z_]\w*\.)*(?:[A-Za-z_]\w*)?Exception\s*:/.test(diagnostic.slice(inner.index+inner[0].length)))return 'unexpected-exception:'+type
  }
  const frames=row.stackTrace.split(/\r\n|\r|\n/).map(s=>s.trim()).filter(s=>/^at\s+/.test(s))
  if(!frames.length)return 'unknown-diagnostic'
  if(type==='System.NotImplementedException'||type==='NotImplementedException'){
    return locatedIn(frames[0],task.codingFiles??[])&&!locatedIn(frames[0],task.testFiles??[])?'not-implemented':'not-implemented-outside-production'
  }
  if(type&&!assertTypes.has(type))return 'unexpected-exception:'+type
  // A setup/teardown or a custom exception may include assertion text; demand
  // a real FluentAssertions assertion-execution stack frame and a test caller.
  const assertion=frames.some(f=>/^at (?:global::)?FluentAssertions\.(?:Execution\.|Primitives\.|Specialized\.|Collections\.|Numeric\.|Types\.|AndConstraint)/.test(f))
  if(assertion){
    const first=frames.find(f=>locatedIn(f,task.testFiles??[]))
    if(first){
      const path=(task.testFiles??[]).find(p=>locatedIn(first,[p])),line=Number(/:line\s+(\d+)\s*$/.exec(first)?.[1])
      if(typeof readSource==='function'&&path&&line){
        let source;try{source=readSource(path)}catch{return 'assertion-source-unavailable'}
        if(typeof source!=='string')return 'assertion-source-unavailable'
        const owner=assertionOwner(source,line)
        if(owner!=='test')return owner==='helper'?'assertion-outside-test-method':'assertion-source-unqualified'
      }
      return 'fluent-assertion'
    }
  }
  return type?'unexpected-exception:'+type:'unknown-diagnostic'
}
// A single synchronous diagnostic batch shares source reads, never snapshots
// across checks, mutations or independent acceptance boundaries.
export function classifyRedFailures(rows,task,readSource){
  const sources=new Map()
  const read=typeof readSource==='function'?path=>{
    if(!sources.has(path)){try{sources.set(path,readSource(path))}catch{sources.set(path,undefined)}}
    return sources.get(path)
  }:undefined
  return rows.map(row=>({name:row.name,method:row.method,cause:redFailureCause(row,task,read),message:row.message,stackTrace:row.stackTrace}))
}
export function redCauseIssues(rows,task,readSource){
  return classifyRedFailures(rows,task,readSource).filter(row=>!['not-implemented','fluent-assertion'].includes(row.cause))
}
