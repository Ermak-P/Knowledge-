// Narrow independent oracle for explicitly planned plain arithmetic and the
// literal console test idiom. Use exact rationals, not Number/eval. Restrict
// hard findings to small binary-exact operands/results so decimal formatting,
// floating-point rounding, helper transforms and custom operators remain the
// responsibility of the semantic reviewer.
function arithmeticContract(task,op){
  const descriptions=[...(task?.criteria??[]).map(c=>c.desc??''),...(task?.requirements??[]).map(r=>[r.quote,r.description,r.expected].filter(Boolean).join(' '))]
  const all=[task?.objective??'',...descriptions].join('\n')
  // A literal whole-line value may be rounded or transformed under a domain
  // contract. Do not claim an exact contradiction for those requirements.
  if(/\b(?:round\w*|truncat\w*|precision|decimal places?|significant digits?|fixed.point|integer division|percent\w*|currency|scale\w*|convert\w*)\b/i.test(all))return false
  const word={'+':'addition','-':'subtraction','*':'multiplication','/':'division'}[op]
  return descriptions.some(d=>/\+\s*,\s*-\s*,\s*\*\s*,\s*\//.test(d)||/\barithmetic\b/i.test(d)&&new RegExp('\\b'+word+'\\b','i').test(d)||['addition','subtraction','multiplication','division'].every(w=>new RegExp('\\b'+w+'\\b','i').test(d)))
}
function fraction(n,d){
  if(d===0n)return null
  if(d<0n){n=-n;d=-d}
  let a=n<0n?-n:n,b=d
  while(b){const r=a%b;a=b;b=r}
  return {n:n/a,d:d/a}
}
function decimalFraction(text){
  const m=/^([+-]?)(\d{1,9})(?:\.(\d{1,8}))?$/.exec(text)
  if(!m)return null
  const digits=m[3]??'',n=BigInt(m[2]+digits)*(m[1]==='-'?-1n:1n)
  return fraction(n,10n**BigInt(digits.length))
}
function binaryExact(v){
  return !!v&&(v.d&(v.d-1n))===0n&&v.n>=-9007199254740991n&&v.n<=9007199254740991n
}
function exactArithmetic(left,right,op){
  const a=decimalFraction(left),b=decimalFraction(right)
  if(!binaryExact(a)||!binaryExact(b))return null
  const r=op==='+'?fraction(a.n*b.d+b.n*a.d,a.d*b.d):op==='-'?fraction(a.n*b.d-b.n*a.d,a.d*b.d):op==='*'?fraction(a.n*b.n,a.d*b.d):op==='/'?fraction(a.n*b.d,a.d*b.n):null
  return binaryExact(r)?r:null
}
export function exactArithmeticFinding(scenario,task){
  if(!task||!/\b(?:void|Task)\s+\w*(?:WritesCorrectResult|DisplaysCorrectResult|OutputsCorrectResult)\w*\s*\(/.test(scenario))return null
  const inputs=[...scenario.matchAll(/(?:^|\n)\s*(?:using\s+)?(?:var|StringReader)\s+(\w+)\s*=\s*new\s+(?:System\.IO\.)?StringReader\s*\(\s*"([+-]?\d{1,9}(?:\.\d{1,8})?)\\(?:r\\)?n([+-]?\d{1,9}(?:\.\d{1,8})?)\\(?:r\\)?n([+*/-])(?:\\(?:r\\)?n)?"\s*\)\s*;/g)]
  if(inputs.length!==1)return null
  const [,,left,right,op]=inputs[0],input=inputs[0][1]
  if(!arithmeticContract(task,op))return null
  const writers=[...scenario.matchAll(/(?:^|\n)\s*(?:using\s+)?(?:var|StringWriter)\s+(\w+)\s*=\s*new\s+(?:System\.IO\.)?StringWriter\s*\(\s*\)\s*;/g)]
  if(writers.length!==1)return null
  const output=writers[0][1]
  const count=name=>[...scenario.matchAll(new RegExp('\\b'+name+'\\b','g'))].length
  const call=new RegExp('\\b[\\w:.]+\\.Run\\s*\\(\\s*'+input+'\\s*,\\s*'+output+'\\s*\\)\\s*;')
  const called=call.exec(scenario)
  if(!called||called.index<inputs[0].index||called.index<writers[0].index||count(input)!==2||count(output)!==3)return null
  const binding=new RegExp('(?:^|\\n)\\s*(?:var|string\\s*\\[\\s*\\])\\s+(\\w+)\\s*=\\s*'+output+'\\.ToString\\s*\\(\\s*\\)\\s*\\.Split\\s*\\([^;]*\\)\\s*;','g')
  const bindings=[...scenario.matchAll(binding)]
  if(bindings.length!==1||bindings[0].index<called.index)return null
  const lines=bindings[0][1]
  if(count(lines)!==2)return null
  const assertion=new RegExp('\\b'+lines+'\\.Should\\s*\\(\\s*\\)\\s*\\.Contain\\s*\\(\\s*"(?:Result: )?([+-]?\\d{1,9}(?:\\.\\d{1,8})?)"\\s*\\)\\s*;','g')
  const assertions=[...scenario.matchAll(assertion)]
  if(assertions.length!==1||assertions[0].index<bindings[0].index)return null
  const expected=decimalFraction(assertions[0][1]),actual=exactArithmetic(left,right,op)
  if(!actual||!expected||expected.n===actual.n&&expected.d===actual.d)return null
  return {index:assertions[0].index,detail:'Independent exact arithmetic: '+left+' '+op+' '+right+' = '+actual.n+(actual.d===1n?'':'/'+actual.d)+', not '+assertions[0][1]+'. Correct the expected result from the planned arithmetic requirement; never alter production to match a wrong oracle. Preserve the test and its intended coverage.'}
}

// Boundary analysis of a common BCL text oracle, independent of the app's
// domain. Recognize only a straight-line chain over captured writer output:
// no inferred data flow, no guessed methods, and no exact-format contracts.
// The counterexample is any valid result followed by a line terminator.
// Exact, small literal arithmetic under an explicit arithmetic contract.
// Requires direct literal input, one Main invocation and actual output flow.
// Unknown ordering, custom rounding, transformed values and arbitrary
// programs are left to semantic review.
export function directConsoleArithmeticFinding(scenario,task,capture){
  const inputs=[...scenario.matchAll(/\bConsole\s*\.\s*SetIn\s*\(\s*new\s+(?:System\.IO\.)?StringReader\s*\(\s*"([+-]?\d{1,9}(?:\.\d{1,8})?)\\(?:r\\)?n([+-]?\d{1,9}(?:\.\d{1,8})?)\\(?:r\\)?n([+*/-])(?:\\(?:r\\)?n)?"\s*\)\s*\)\s*;/g)]
  if(inputs.length!==1||[...scenario.matchAll(/\bConsole\s*\.\s*SetIn\s*\(/g)].length!==1)return null
  const [m]=inputs,[,left,right,op]=m
  if(!arithmeticContract(task,op))return null
  const calls=[...scenario.matchAll(/\b[\w:.]+\.Main\s*\([^;]*\)\s*;/g)]
  if(calls.length!==1||calls[0].index<=Math.max(m.index,capture.redirectIndex)||calls[0].index>=capture.index)return null
  const tail=scenario.slice(capture.readEnd)
  const assertions=[...tail.matchAll(new RegExp('\\b'+capture.name+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*(?:Contain|Be)\\s*\\(\\s*"(?:Result: )?([+-]?\\d{1,9}(?:\\.\\d{1,8})?)"\\s*\\)\\s*;','g'))]
  if(assertions.length!==1||new RegExp('\\b'+capture.name+'\\s*=(?!=)').test(tail.slice(0,assertions[0].index)))return null
  const expected=decimalFraction(assertions[0][1]),actual=exactArithmetic(left,right,op)
  if(!actual||!expected||expected.n===actual.n&&expected.d===actual.d)return null
  return {index:capture.readEnd+assertions[0].index,detail:'Independent exact arithmetic: '+left+' '+op+' '+right+' = '+actual.n+(actual.d===1n?'':'/'+actual.d)+', not '+assertions[0][1]+'. Derive the expected value from the requirement, not the implementation.'}
}
