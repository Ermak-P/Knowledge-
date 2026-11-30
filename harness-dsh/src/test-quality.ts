// Focused C# test-quality checks; not a substitute for a compiler or semantic review.
// Scan only assigned test sources. Report exact paths/lines, not entire files.
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { safePath } from './dotnet.ts'

function nonBinaryFraction(literal){
  const match=/^(-?\d+)\.(\d{1,12})[dDfF]?$/.exec(literal)
  if(!match)return false
  return BigInt(match[1]+match[2])%(5n**BigInt(match[2].length))!==0n
}
export function inspectTestSource(path,source){
  // Preserve line numbers and ordinary C# string literals while discarding
  // comments. This intentionally recognizes common assertion idioms only.
  const code=source.replace(/@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,m=>m.startsWith('//')||m.startsWith('/*')?m.replace(/[^\r\n]/g,' '):m)
  const issues=[]
  const add=(match,kind,detail)=>issues.push({path,line:1+code.slice(0,match.index).split('\n').length-1,kind,detail})
  for(const m of code.matchAll(/\b(?:Throw(?:Async|Exactly|ExactlyAsync)?|Throws(?:Async|Any|AnyAsync)?)\s*<\s*(?:global::)?(?:System\.)?Exception\s*>/g))
    add(m,'broad-exception','Assert the specific documented exception or observable error, not Exception; a NotImplementedException scaffold must not satisfy the assertion.')
  for(const m of code.matchAll(/\.Should\s*\(\s*\)\s*\.Be\s*\(\s*(-?\d+\.\d{1,12}[dDfF]?)\s*[,)]/g))
    if(nonBinaryFraction(m[1]))add(m,'floating-equality','For floating-point arithmetic use a justified numeric tolerance (BeApproximately / Within); use exact equality for exact decimal or integral semantics.')
  for(const m of code.matchAll(/\.Should\s*\(\s*\)\s*\.Contain\s*\(\s*"[-+]?\d+(?:[.,]\d+)?"\s*[,)]/g))
    add(m,'numeric-substring','Verify the complete result line or parse and compare the actual numeric output; a substring can match an incorrect value or a prompt.')
  const culture=/\b(?:InvariantCulture|CurrentCulture\s*=|CurrentUICulture\s*=|DefaultThreadCurrentCulture\s*=|SetCulture\s*\(|Culture\s*\(|CultureInfo\.GetCultureInfo\s*\()/
  if(!culture.test(code)){
    for(const m of code.matchAll(/\bnew\s+(?:System\.IO\.)?StringReader\s*\(\s*"[^"\r\n]*\d+[.,]\d+[^"\r\n]*"/g))
      add(m,'uncontrolled-culture','Pin the required culture in the test or pass an explicit culture to the API; restore ambient culture in finally/teardown. Test the actual parsing and output.')
  }
  // Target recognizable error assertions in individual attributed tests.
  const tests=[...code.matchAll(/^\s*\[(?:TestMethod|Fact|Test)(?:Attribute)?(?:\([^\]\r\n]*\))?\]/gm)]
  for(let i=0;i<tests.length;i++){
    const start=tests[i].index,body=code.slice(start,tests[i+1]?.index??code.length)
    const errorIntent=/\b(?:void|Task)\s+\w*(?:Error|Invalid|Unsupported|DivisionByZero)\w*\s*\(/i.test(body)
    if(!errorIntent)continue
    const negative=/\bAssert\s*\.\s*IsFalse\s*\(\s*(\w+)\.ToString\s*\(\s*\)\.Contains\s*\(/.exec(body)
    if(negative&&/\bnew\s+(?:System\.IO\.)?StringWriter\s*\(/.test(body)&&/\bAssert\s*\.\s*AreNotEqual\s*\(\s*0\s*,/.test(body)){
      const output=negative[1]
      const positive=[
        '(?:Assert\\s*\\.\\s*IsFalse\\s*\\(\\s*|Assert\\s*\\.\\s*IsTrue\\s*\\(\\s*!)string\\.IsNullOrWhiteSpace\\s*\\(\\s*'+output+'\\.ToString',
        'Assert\\s*\\.\\s*IsTrue\\s*\\(\\s*'+output+'\\.ToString',
        'StringAssert\\s*\\.\\s*(?:Contains|StartsWith|Matches)\\s*\\(\\s*'+output+'\\.ToString',
        'Assert\\s*\\.\\s*AreEqual\\s*\\([^;\\r\\n]*,\\s*'+output+'\\.ToString',
        output+'\\.ToString\\s*\\(\\s*\\)\\.Should\\s*\\(\\s*\\)\\.(?:NotBeNullOrWhiteSpace|NotBeEmpty|Be|Contain)\\s*\\('
      ].some(p=>new RegExp(p,'i').test(body))
      if(!positive)add({index:start+negative.index},'missing-observable-error','A nonzero exit code plus absence of an echoed input passes even with empty output. Assert a meaningful error line or diagnostic on the actual output stream.')
    }
    const weak=/\bAssert\s*\.\s*IsNotNull\s*\(\s*(\w+\.Error)\s*[,)]/.exec(body)
    if(weak){
      const expr=weak[1].replace('.','\\.')
      const positive=[
        '(?:Assert\\s*\\.\\s*IsFalse\\s*\\(\\s*|Assert\\s*\\.\\s*IsTrue\\s*\\(\\s*!)string\\.IsNullOrWhiteSpace\\s*\\(\\s*'+expr,
        'StringAssert\\s*\\.\\s*(?:Contains|StartsWith|Matches)\\s*\\(\\s*'+expr,
        expr+'\\.Should\\s*\\(\\s*\\)\\.(?:NotBeNullOrWhiteSpace|NotBeEmpty|Be|Contain)\\s*\\(',
        'Assert\\s*\\.\\s*AreEqual\\s*\\([^;\\r\\n]*,\\s*'+expr
      ].some(p=>new RegExp(p,'i').test(body))
      if(!positive)add({index:start+weak.index},'empty-error-message','A non-null string can still be empty. Assert a nonblank meaningful diagnostic when error reporting is required.')
    }
  }
  return issues
}
export function inspectAssignedTests(root,paths){
  const issues=[]
  for(const p of [...new Set(paths)].filter(p=>/\.cs$/i.test(p))){
    const target=resolve(root,safePath(root,p,'hash'))
    if(!existsSync(target))continue
    const st=lstatSync(target)
    if(!st.isFile()||st.size>2*1024*1024)throw Error('test quality inspection unavailable: '+p)
    issues.push(...inspectTestSource(p,readFileSync(target,'utf8')))
    if(issues.length>100)throw Error('test quality inspection exceeds 100 findings; narrow task scope')
  }
  return issues
}
