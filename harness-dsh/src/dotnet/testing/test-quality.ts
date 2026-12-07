// Focused C# test-quality checks; not a substitute for a compiler or semantic review.
// Scan only assigned test sources. Report exact paths/lines, not entire files.
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { safePath } from '../discovery/workspace-paths.ts'
import { plannedFramework } from '../../core/planning/planning-boundary.ts'
import {helperAssertionFindings} from '../../core/testing/test-assertion-boundary.ts'
import {createConsoleQualityChecks} from './console-quality.ts'
import {extensionTestFindings} from './extension-quality.ts'

function nonBinaryFraction(literal){
  const match=/^(-?\d+)\.(\d{1,12})[dDfF]?$/.exec(literal)
  if(!match)return false
  return BigInt(match[1]+match[2])%(5n**BigInt(match[2].length))!==0n
}
export function inspectTestSource(path,source,task){
  // Preserve line numbers and ordinary C# string literals while discarding
  // comments. This intentionally recognizes common assertion idioms only.
  const code=source.replace(/@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,m=>m.startsWith('//')||m.startsWith('/*')?m.replace(/[^\r\n]/g,' '):m)
  const issues=[],positions=[]
  const add=(match,kind,detail)=>{positions.push(match.index);issues.push({path,line:code.slice(0,match.index).split('\n').length,kind,detail})}
  for(const finding of extensionTestFindings(source,task))add({index:finding.index},finding.kind,finding.detail)
  for(const finding of helperAssertionFindings(source))add({index:finding.index},finding.kind,finding.detail)
  const consoleChecks=createConsoleQualityChecks(code,task,add)
  consoleChecks.captureHelpers()
  // Mask literal contents before checking attribute arguments.
  const masked=code.replace(/@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,m=>m.replace(/[^\r\n]/g,' '))
  for(const m of masked.matchAll(/\[\s*(?:(?:global::)?NUnit\.Framework\.)?TestCase(?:Attribute)?\s*\(([^)\]]*)\)\s*\]/g)){
    if(/(?:^|[^\w.])(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:[eE][+-]?[\d_]+)?[mM]\b/.test(m[1]))
      add(m,'nunit-decimal-attribute','Decimal literals are invalid C# attribute arguments (CS0182). Preserve exact decimal inputs/expected values in TestCaseSource or ordinary Test methods.')
  }
  for(const m of code.matchAll(/\b(?:var|string)\s+(\w+)\s*=\s*typeof\s*\([^;]+?\)\s*\.Assembly\.Location\s*;/g)){
    const tail=code.slice(m.index+m[0].length)
    const use=new RegExp('\\bFileName\\s*=\\s*'+m[1]+'\\s*[,;}]').exec(tail)
    if(use&&!new RegExp('\\b'+m[1]+'\\s*=(?!=)').test(tail.slice(0,use.index)))
      add({index:m.index+m[0].length+use.index},'managed-assembly-process','Assembly.Location is a managed assembly path, not a verified executable. Use the planned test seam or verified dotnet host/apphost and runtime files.')
  }
  for(const m of code.matchAll(/^\s*(\w+)\.WaitForExit\s*\(\s*[\d_]+\s*\)\s*;\s*(?:return\s+)?(?:\(\s*)?\1\.ExitCode\b/gm))
    add(m,'ignored-process-timeout','WaitForExit(timeout) can return false. Check the result, terminate/dispose on timeout, read ExitCode only after confirmed exit; drain both redirected streams concurrently.')
  for(const m of code.matchAll(/\b(?:Throw(?:Async|Exactly|ExactlyAsync)?|Throws(?:Async|Any|AnyAsync)?)\s*<\s*(?:global::)?(?:System\.)?Exception\s*>/g))
    add(m,'broad-exception','Assert the specific documented exception or observable error, not Exception; a NotImplementedException scaffold must not satisfy the assertion.')
  for(const m of code.matchAll(/\.Should\s*\(\s*\)\s*\.Be\s*\(\s*(-?\d+\.\d{1,12}[dDfF]?)\s*[,)]/g))
    if(nonBinaryFraction(m[1]))add(m,'floating-equality','For floating-point arithmetic use a justified numeric tolerance (BeApproximately / Within); use exact equality for exact decimal or integral semantics.')
  // Only block a numeric Contain when the receiver is demonstrably a string.
  // Unknown/custom return types and collections must reach the real compiler.
  const tests=[...code.matchAll(/^\s*\[(?:TestMethod|DataTestMethod|DataRow|DynamicData|Fact|Theory|InlineData|MemberData|ClassData|Test|TestCase|TestCaseSource)(?:Attribute)?(?:\([^\]\r\n]*\))?\]/gm)]
  const testAt=index=>{const i=tests.findLastIndex(t=>t.index<=index);return i<0?'':code.slice(tests[i].index,tests[i+1]?.index??code.length).match(/\b(?:void|Task)\s+(\w+)\s*\(/)?.[1]??''}
  const localPrefix=index=>{const t=tests.filter(t=>t.index<=index).at(-1);return code.slice(t?.index??0,index)}
  for(const m of code.matchAll(/\.Should\s*\(\s*\)\s*\.Contain\s*\(\s*"[-+]?\d+(?:[.,]\d+)?"\s*[,)]/g)){
    const prefix=localPrefix(m.index),receiver=prefix.slice(prefix.lastIndexOf(';')+1).trim()
    const id=/^(\w+)$/.exec(receiver)?.[1]
    const knownString=/\.ToString\s*\(\s*\)\s*$/.test(receiver)||/^"(?:\\.|[^"\\])*"$/.test(receiver)||
      !!id&&new RegExp('\\b(?:string|String|System\\.String)\\s+'+id+'\\s*(?:=|;)').test(prefix)||
      !!id&&new RegExp('\\bvar\\s+'+id+'\\s*=\\s*[^;\\r\\n]+\\.ToString\\s*\\(\\s*\\)(?:\\s*\\.Split\\s*\\([^;]*\\)\\s*\\.(?:Last|First)(?:OrDefault)?\\s*\\([^;]*\\))?\\s*;').test(prefix)
    if(knownString)add(m,'numeric-substring','Extract the contract-defined numeric result (including prompt-prefixed output when allowed) and compare its value; substring matching can accept a larger value.')
  }
  const stringHelpers=[...code.matchAll(/\b(?:private|internal|public)\s+static\s+(?:string|System\.String)\s+(\w+)\s*\(/g)].map(m=>m[1])
  for(const m of code.matchAll(/\b(\w+)\s*\.Should\s*\(\s*\)\s*\.Contain\s*\(\s*(\w+|"[-+]?\d+(?:[.,]\d+)?")\s*[,)]/g)){
    const prefix=localPrefix(m.index)
    const actual=stringHelpers.some(name=>new RegExp('\\bvar\\s+'+m[1]+'\\s*=\\s*'+name+'\\s*\\(').test(prefix))
    const numeric=m[2].startsWith('"')||new RegExp('\\bvar\\s+'+m[2]+'\\s*=\\s*\\([\\d\\s.mMdDfF+*/()-]+\\)\\.ToString\\s*\\(').test(prefix)
    if(actual&&numeric)add(m,'numeric-substring','A string-returning helper must be checked for the actual numeric result, not a substring. Parse and compare the required value.')
  }
  consoleChecks.lineParser()
  // Parameterized numeric oracles are not string membership checks. Recognize
  // the typed numeric parameter and a known string or textual result tuple;
  // do not flag arbitrary collections with legitimate exact membership.
  for(const m of code.matchAll(/\b(\w+)\s*\.Should\s*\(\s*\)\s*\.Contain\s*\(\s*(\w+)\s*\.ToString\s*\([^;\r\n]*\)\s*[,)]/g)){
    const prefix=localPrefix(m.index),receiver=m[1],expected=m[2]
    const numeric=new RegExp('\\b(?:decimal|double|float|sbyte|byte|short|ushort|int|uint|long|ulong)\\s+'+expected+'\\b').test(prefix)
    const text=new RegExp('\\b(?:string|String|System\\.String)\\s+'+receiver+'\\b|\\bvar\\s+'+receiver+'\\s*=\\s*[^;\\r\\n]+\\.ToString\\s*\\(\\s*\\)\\s*;').test(prefix)
    const tupleText=/^(?:message|output|resultText)$/i.test(receiver)&&new RegExp('\\bvar\\s*\\(\\s*\\w+\\s*,\\s*'+receiver+'\\s*\\)\\s*=').test(prefix)
      &&/\b(?:message|text|string|output)\b/i.test([task?.objective??'',...(task?.criteria??[]).map(c=>c.desc??'')].join(' '))
    if(numeric&&(text||tupleText))add(m,'numeric-substring','A parameterized expected numeric value must be parsed from the actual result and compared as a number; Contain(expected.ToString(...)) also accepts different values such as 55 for 5.')
  }
  // FluentAssertions collection predicates are expression trees. TryParse
  // with out variables/discards inside them does not compile; checking that
  // any token parses also accepts a completely incorrect numeric result.
  for(const m of code.matchAll(/\.Should\s*\(\s*\)\s*\.Contain\s*\(\s*\w+\s*=>\s*(?:System\.)?(?:decimal|double|float|int|long|Decimal|Double|Single|Int32|Int64)\.TryParse\s*\([^;]*?\bout\s+(?:_|(?:var|decimal|double|float|int|long)\s+\w+)[^;]*;/g))
    add(m,'numeric-parse-predicate','Parse the intended result before asserting; out declarations/discards in FluentAssertions expression-tree predicates are unsupported and accepting any parseable token is not an exact numeric oracle. Compare the parsed value with the expected value.')
  consoleChecks.parameterizedText()
  const framework=plannedFramework(task??{})
  const observedFrameworks=[
    ['nunit',/\busing\s+NUnit\.Framework\s*;/],
    ['mstest',/\busing\s+Microsoft\.VisualStudio\.TestTools\.UnitTesting\s*;/],
    ['xunit',/\busing\s+Xunit\s*;/i]
  ].filter(([,re])=>re.test(code)).map(([name])=>name)
  // Never infer a framework from Assert alone. Only explicit foreign imports
  // or unmistakable assertion dialects are hard findings.
  const active=framework??(observedFrameworks.length===1?observedFrameworks[0]:null)
  if(observedFrameworks.length>1||framework&&observedFrameworks.some(n=>n!==framework))
    add({index:0},'mixed-test-framework','Use the single planned test framework and matching attributes/assertions; remove unrelated framework imports. Do not change package references to fit invalid tests.')
  if(active&&active!=='nunit')for(const m of code.matchAll(/\bAssert\s*\.\s*That\s*\(/g))
    add(m,'foreign-assertion-api','Assert.That / Is / Does belong to NUnit, not '+active+'. Use the chosen framework assertion API without weakening the oracle.')
  if(active==='nunit')for(const m of code.matchAll(/\bAssert\s*\.\s*(?:AreEqual|AreNotEqual|IsNotNull|IsTrue|IsFalse)\s*\(/g))
    if(framework==='nunit'&&/\busing\s+Microsoft\.VisualStudio\.TestTools\.UnitTesting\s*;/.test(code))add(m,'foreign-assertion-api','Use the selected NUnit assertion API; do not mix MSTest.')
  consoleChecks.scenarios(tests)
  // Stable identity ignores line movement during repair. Same-method same-kind
  // findings are counted, not mistaken for new findings when shifted.
  for(let i=0;i<issues.length;i++)issues[i].scope=testAt(positions[i])
  return issues
}
export function inspectAssignedTests(root,paths,task){
  const issues=[]
  for(const p of [...new Set(paths)].filter(p=>/\.cs$/i.test(p))){
    const target=resolve(root,safePath(root,p,'hash'))
    if(!existsSync(target))continue
    const st=lstatSync(target)
    if(!st.isFile()||st.size>2*1024*1024)throw Error('test quality inspection unavailable: '+p)
    issues.push(...inspectTestSource(p,readFileSync(target,'utf8'),task))
    if(issues.length>100)throw Error('test quality inspection exceeds 100 findings; narrow task scope')
  }
  return issues
}

// A language-specific oracle conflict is advisory to Coding, not proof of
// a test defect. The lifecycle must obtain independent grounded diagnosis.
export function suspectedFrozenOracleFindings(findings){
  return findings.filter(i=>i.kind==='incorrect-arithmetic-oracle').slice(0,8)
}
