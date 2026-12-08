// C# console and BCL text-capture assertion checks. Keep application-specific
// literal arithmetic recognizers behind the explicit arithmetic contract.
// Lexical checks are narrow; independent source review remains mandatory.
import {capturedConsoleStrings,numericStringWriterAssertions} from './console-oracle.ts'
import {exactArithmeticFinding,directConsoleArithmeticFinding} from './literal-arithmetic-oracle.ts'

function capturedTextBoundaryFinding(code,scenario,task){
  const contract=[task?.objective??'',...(task?.criteria??[]).map(c=>c.desc??'')].join('\n')
  if(!/\b(?:console|TextWriter|human.readable)\b/i.test(contract)||!/\b(?:output|result|writes?|display\w*)\b/i.test(contract)||
    /\b(?:exact (?:text|output|format)|without (?:a )?(?:final |trailing )?(?:newline|line terminator)|no (?:final |trailing )?(?:newline|line terminator)|byte.for.byte)\b/i.test(contract))return null
  // Recognize local helpers whose entire body is a newline Split preserving
  // empty entries. A trim, predicate, or RemoveEmptyEntries is not this case.
  const splitHelpers=[...code.matchAll(/(?:^|\n)\s*(?:private|internal|public)\s+static\s+(?:List\s*<\s*string\s*>|string\s*\[\s*\]|IEnumerable\s*<\s*string\s*>)\s+(\w+)\s*\(\s*string\s+(\w+)\s*\)\s*\{\s*return\s+\2\.Split\s*\(\s*new\s*\[\s*\]\s*\{\s*"(?:\\r\\n|\\n)"(?:\s*,\s*"(?:\\r\\n|\\n)")?\s*\}\s*,\s*(?:System\.)?StringSplitOptions\.None\s*\)(?:\.ToList\s*\(\s*\))?\s*;\s*\}/g)]
  if(!splitHelpers.length)return null
  const captures=[...code.matchAll(/(?:^|\n)\s*(?:private|internal|public)\s+static\s+void\s+(\w+)\s*\([^)]*\bout\s+string\s+(\w+)\s*\)\s*\{([^{}]*)\}/g)].filter(m=>{
    const writers=[...m[3].matchAll(/\b(?:var|StringWriter)\s+(\w+)\s*=\s*new\s+(?:System\.IO\.)?StringWriter\s*\(\s*\)\s*;/g)]
    return writers.length===1&&new RegExp('\\b'+m[2]+'\\s*=\\s*'+writers[0][1]+'\\.ToString\\s*\\(\\s*\\)\\s*;\\s*$').test(m[3])&&[...m[3].matchAll(new RegExp('\\b'+m[2]+'\\b','g'))].length===1
  })
  for(const cap of captures)for(const split of splitHelpers){
    const call=new RegExp('\\b'+cap[1]+'\\s*\\([^;]*\\bout\\s+var\\s+(\\w+)\\s*\\)\\s*;','g')
    for(const m of scenario.matchAll(call)){
      const tail=scenario.slice(m.index+m[0].length)
      const chain=new RegExp('^\\s*(?:var|List\\s*<\\s*string\\s*>|string\\s*\\[\\s*\\])\\s+(\\w+)\\s*=\\s*'+split[1]+'\\s*\\(\\s*'+m[1]+'\\s*\\)\\s*;\\s*(?:var|string)\\s+(\\w+)\\s*=\\s*\\1\\.Last\\s*\\(\\s*\\)\\s*;\\s*(?:var|decimal|double|float|int|long)\\s+(\\w+)\\s*=\\s*(?:decimal|double|float|int|long|System\\.(?:Decimal|Double|Single|Int32|Int64))\\.Parse\\s*\\(\\s*\\2\\s*[,)]([^;]*);').exec(tail)
      if(!chain)continue
      const after=tail.slice(chain[0].length),value=chain[3]
      if(!new RegExp('(?:Assert\\s*\\.\\s*That\\s*\\(\\s*'+value+'\\s*,\\s*Is\\.EqualTo\\s*\\(|'+value+'\\.Should\\s*\\(\\s*\\)\\s*\\.Be\\s*\\(|Assert\\s*\\.\\s*(?:Equal|AreEqual)\\s*\\([^;]*,\\s*'+value+'\\s*\\))').test(after))continue
      return {index:m.index+m[0].length+chain[0].indexOf('.Parse'),detail:'Captured output can validly end in a line terminator. Split with StringSplitOptions.None preserves a final empty token, so Last() then Parse() fails before the value assertion even for correct output (e.g. "7\\n"). Select the intended result by an explicit output contract; tolerate permitted terminators/labels without weakening the value or error assertion. Do not change production to accommodate this test helper.'}
    }
  }
  return null
}

// A bounded, straight-line helper that pins and restores the current culture
// around the actual input construction and Run call. Do not credit a helper
// name alone or a culture assignment in an unrelated scenario.
function culturePinnedHelpers(code){
  const names=[]
  const methods=[...code.matchAll(/\b(?:private|internal|public)\s+static\s+void\s+(\w+)\s*\(\s*string\s+(\w+)[^()]*\)\s*\{\s*var\s+(\w+)\s*=\s*CultureInfo\.CurrentCulture\s*;\s*try\s*\{([^{}]*)\}\s*finally\s*\{\s*CultureInfo\.CurrentCulture\s*=\s*\3\s*;\s*\}\s*\}/g)]
  for(const m of methods){
    const body=m[4]
    const pin=/^\s*CultureInfo\.CurrentCulture\s*=\s*CultureInfo\.(?:InvariantCulture|GetCultureInfo\s*\(\s*"[^"]+"\s*\))\s*;/.exec(body)
    const reader=new RegExp('\\b(?:var|StringReader)\\s+(\\w+)\\s*=\\s*new\\s+(?:System\\.IO\\.)?StringReader\\s*\\(\\s*'+m[2]+'\\s*\\)\\s*;').exec(body)
    if(!pin||!reader||reader.index<pin[0].length||[...body.matchAll(/CultureInfo\.CurrentCulture\s*=/g)].length!==1)continue
    if(!new RegExp('\\b[\\w:.]+\\.Run\\s*\\(\\s*'+reader[1]+'\\s*,').test(body))continue
    if(/\b(?:if|return|throw|while|for|switch|goto)\b/.test(body))continue
    names.push(m[1])
  }
  return names
}
function consoleContract(task){
  const text=[task?.objective??'',...(task?.requirements??[]).flatMap(r=>[r.quote??'',r.description??r.expected??'']),...(task?.criteria??[]).map(c=>c.desc??'')].join('\n')
  return {separate:!/\b(?:single.expression|single (?:input )?line|one (?:input )?line)\b/i.test(text)&&/\b(?:prompt.before.read|each prompt position|separate (?:input )?lines)\b/i.test(text)&&/\b(?:two (?:decimal |numeric )?operands|two numbers)\b/i.test(text),
    formatFlexible:/\b(?:any equivalent|equivalent (?:decimal|numeric|representations?)|formatting (?:is )?unspecified|label(?:led)? or bare)\b/i.test(text)&&!/\b(?:must|shall|required to)\s+(?:use|include|start with)\s+["']?Result:/i.test(text)}
}
export function createConsoleQualityChecks(code,task,add){
  // Recognize local console-capture helpers (including try/finally). Restrict
  // hard findings to explicit Console.SetOut and StringWriter data flow.
  const captureMethods=[...code.matchAll(/\b(?:private|internal|public)\s+static\s+(?:string|int|void)\s+(\w+)\s*\([^()]*\)\s*\{((?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\}/g)].map(m=>{
    const writer=/\b(?:var|StringWriter)\s+(\w+)\s*=\s*new\s+(?:System\.IO\.)?StringWriter\s*\(\s*\)\s*;/.exec(m[2])?.[1]
    if(!writer||!new RegExp('\\bConsole\\.SetOut\\s*\\(\\s*'+writer+'\\s*\\)').test(m[2]))return null
    const returnsText=new RegExp('\\breturn\\s+'+writer+'\\.ToString\\s*\\(\\s*\\)\\s*;').test(m[2])
    return {name:m[1],body:m[2],index:m.index,writer,returnsText}
  }).filter(Boolean)
  return {
    captureHelpers(){
  for(const outer of captureMethods.filter(m=>m.returnsText)){
    for(const inner of captureMethods){
      if(inner===outer||inner.returnsText)continue
      const call=new RegExp('(?<![\\w.])'+inner.name+'\\s*\\([^;]*\\)\\s*;')
      if(!call.test(outer.body))continue
      // The nested invocation replaces Console.Out and restores it before the
      // outer writer is read. Reject only the discarded inner capture idiom.
      if(!/\bConsole\.SetOut\s*\(\s*\w+\s*\)\s*;/.test(inner.body)||/\bConsole\.(?:Write|WriteLine)\s*\(/.test(outer.body)||new RegExp('\\b'+inner.name+'\\s*\\([^;]*\\b'+outer.writer+'\\b').test(outer.body))continue
      if(/\bConsole\.Out\s*;/.test(inner.body)&&/\bfinally\s*\{[\s\S]*?\bConsole\.SetOut\s*\(/.test(inner.body)&&!new RegExp('\\b'+inner.writer+'\\s*\\.\\s*(?:ToString|GetStringBuilder)\\s*\\(').test(inner.body))
        add({index:outer.index},'shadowed-console-capture','Nested console helper redirects Console.Out to a different writer and discards it. Use one shared writer or return the inner captured output; verify the actual application output.')
    }
  }
    },
    lineParser(){
  // A capture/parse chain that treats every whole line as a number, then
  // calls Single/First, assumes a result-only line and throws on valid
  // prompt-prefixed output. Do not apply to explicit line-format contracts.
  const lineContract=[task?.objective??'',...(task?.requirements??[]).map(r=>r.description??r.expected??''),task?.context??''].join('\n')
  if(/\bConsole\s*\.\s*SetOut\s*\(/.test(code)&&!/\b(?:result|numeric (?:value|output))\b[^.\n]{0,60}\b(?:on (?:its )?own line|on a separate line|standalone line|line by itself)\b/i.test(lineContract)){
    for(const m of code.matchAll(/\b\w+\s*\.\s*ToString\s*\(\s*\)\s*\.\s*Split\s*\([^;]{1,1800}?\b(?:decimal|double|float|int|long|Decimal|Double|Int32|Int64)\s*\.\s*TryParse\s*\([^;]{1,1200}?\.\s*(?:Single|First)\s*\(/g))
      add(m,'overconstrained-console-parser','A whole-line numeric parser followed by unchecked Single/First can reject correct output when prompts and the result share a line. Redirected input is not echoed. Respect all contract-permitted output formats, identify the intended result (not any numeric token), assert extraction and compare exact value.')
  }
    },
    parameterizedText(){
  // Numeric strings in literal NUnit parameter cases must not turn output
  // assertions into substring matches (e.g. expected "5" accepts "50").
  if(/\b(?:console|TextWriter|StringWriter)\b/i.test([task?.objective??'',task?.context??'',...(task?.requirements??[]).map(r=>r.description??r.expected??''),...(task?.criteria??[]).map(c=>c.desc??'')].join('\n'))){
    for(const m of numericStringWriterAssertions(code))add(m,'numeric-substring','Numeric string parameters in captured output require parsing the actual result and comparing its value, not Contain(expected).')
  }
    },
    scenarios(tests){
  const contract=consoleContract(task),pinnedHelpers=culturePinnedHelpers(code)
  if(contract.formatFlexible){
    const prefix=/=>\s*\w+\s*\.\s*(?:StartsWith|Equals)\s*\(\s*"Result:"(?:\s*,\s*StringComparison\.\w+)?\s*\)\s*(?=\))/g
    for(const m of code.matchAll(prefix))add(m,'overconstrained-result-format','The plan explicitly permits equivalent numeric representations. A mandatory Result: label rejects a valid bare result. Select the result line and parse its numeric value; permit labelled and bare representations and preserve the precise value assertion.')
  }
  const culture=/\b(?:CurrentCulture\s*=|DefaultThreadCurrentCulture\s*=|SetCulture\s*\(|SetCultureAttribute\s*\()/
  const injectedCulture=/\bRun\s*\([^;\r\n]*(?:CultureInfo\s*\.\s*(?:InvariantCulture|GetCultureInfo)|new\s+CultureInfo\s*\()/
  // A fixture used in a different test is not evidence that this console
  // scenario runs under that culture. Recognize explicit per-test or setup use.
  const setupCulture=[...code.matchAll(/\[(?:SetUp|TestInitialize|OneTimeSetUp)(?:Attribute)?(?:\([^\]]*\))?\]([^\[]*)/g)].some(m=>/CurrentCulture\s*=|DefaultThreadCurrentCulture\s*=|new\s+CultureFixture\b/.test(m[1]))
    ||/\[(?:SetCulture|SetCultureAttribute)\s*\(/.test(code.slice(0,tests[0]?.index??0))
  const fixtureDeclared=/\bclass\s+CultureFixture\b[\s\S]*?\b(?:CurrentCulture|DefaultThreadCurrentCulture)\s*=/.test(code)
  const sections=tests.length?tests.map((t,i)=>({start:t.index,body:code.slice(t.index,tests[i+1]?.index??code.length)})):[{start:0,body:code}]
  for(const {start,body} of sections){
    const scenarioBody=body.split(/\n\s*(?:private|internal|public)\s+(?:sealed\s+)?class\s+/)[0]
    const helperPinned=pinnedHelpers.some(name=>new RegExp('\\b'+name+'\\s*\\(').test(scenarioBody))
    const pinned=helperPinned||setupCulture||culture.test(scenarioBody)||injectedCulture.test(scenarioBody)||fixtureDeclared&&/\b(?:new\s+CultureFixture\s*\(|CultureFixture\s+\w+\s*=\s*new\s*\()/.test(scenarioBody)
    if(!pinned)for(const m of scenarioBody.matchAll(/\bnew\s+(?:System\.IO\.)?StringReader\s*\(\s*"[^"\r\n]*\d+[.,]\d+[^"\r\n]*"/g))
      add({index:start+m.index},'uncontrolled-culture','Pin or inject the intended culture in this console scenario (and restore it); a culture fixture in another test is insufficient.')
    if(contract.separate){
      const positive=/\b(?:void|Task)\s+\w*(?:Adds|Subtracts|Multiplies|Divides|PrintsResult|WritesCorrectResult|DisplaysCorrectResult|PromptBeforeRead|WritesEachPrompt|Writes_Each_Prompt|ParsesSigned|Parses_Signed|DeclaredCulture|Declared_Culture)\w*\s*\(/i.test(scenarioBody)
      const boundaryError=/\b(?:void|Task)\s+\w*(?:Second_?Operand|First_?Operand|Unsupported_?Operation|Divid\w*_?By_?Zero|Division_?By_?Zero|Arithmetic_?Overflows?|End_?Of_?Input)\w*\s*\(/i.test(scenarioBody)
      const helperCalls=pinnedHelpers.join('|')
      const readers='(?:new\\s+(?:System\\.IO\\.)?StringReader|new\\s+PromptOrderingReader'+(helperCalls?'|(?:'+helperCalls+')':'')+')'
      const literals=new RegExp('\\b'+readers+'\\s*\\(\\s*"([^"\\r\\n]+)"','g')
      for(const m of scenarioBody.matchAll(literals)){
        const expression=/^\s*[+-]?\d+(?:[.,]\d+)?\s+[+*/-]\s+[+-]?\d+(?:[.,]\d+)?\s*$/.test(m[1])
        const boundaryExpression=/^\s*\S+\s+[+*/%^-]\s+\S+\s*$/.test(m[1])||/^\s*[+-]?\d+(?:[.,]\d+)?\s+[+*/%^-]\s*$/.test(m[1])
        if(!/\\[rn]/.test(m[1])&&(positive&&expression||boundaryError&&boundaryExpression))
          add({index:start+m.index},'wrong-console-input-protocol','This scenario supplies multiple logical values on one line, but the plan requires separate prompts/reads. Supply one newline-delimited value per read in the declared order; preserve operands, operation, expected result or exact error/EOF position.')
      }
    }
    if(!tests.length)continue
    const boundary=capturedTextBoundaryFinding(code,scenarioBody,task)
    if(boundary)add({index:start+boundary.index},'captured-text-boundary',boundary.detail)
    const arithmetic=exactArithmeticFinding(scenarioBody,task)
    if(arithmetic)add({index:start+arithmetic.index},'incorrect-arithmetic-oracle',arithmetic.detail)
    const captured=capturedConsoleStrings(scenarioBody)
    for(const capture of captured){
      const tail=scenarioBody.slice(capture.readEnd)
      if(new RegExp('\\b'+capture.name+'\\s*=(?!=)').test(tail))continue
      const arithmetic=directConsoleArithmeticFinding(scenarioBody,task,capture)
      if(arithmetic)add({index:start+arithmetic.index},'incorrect-arithmetic-oracle',arithmetic.detail)
      for(const m of tail.matchAll(new RegExp('\\b'+capture.name+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*Contain\\s*\\(\\s*"[-+]?\\d+(?:[.,]\\d+)?"\\s*[,)]','g')))
        add({index:start+capture.readEnd+m.index},'numeric-substring','Captured text substring is not an exact numeric result: e.g. 12 also matches 120. Extract the contract-defined result and compare the numeric value.')
    }
    // Process-backed E2E aliases are actual stream observations, not arbitrary
    // variables named output/error. Reuse the console oracle below.
    const processText=[...scenarioBody.matchAll(/\b(?:var|string|String)\s+(\w+)\s*=\s*(?:await\s+)?\w+\s*\.\s*Standard(?:Output|Error)\s*\.\s*ReadToEnd(?:Async)?\s*\(\s*\)(?:\.ConfigureAwait\(false\))?\s*;/g)]
      .filter(m=>!new RegExp('\\b'+m[1]+'\\s*=(?!=)').test(scenarioBody.slice(m.index+m[0].length)))
    for(const m of processText)for(const assertion of scenarioBody.slice(m.index+m[0].length).matchAll(new RegExp('\\b'+m[1]+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*Contain\\s*\\(\\s*"[-+]?\\d+(?:[.,]\\d+)?"\\s*[,)]','g')))
      add({index:start+m.index+m[0].length+assertion.index},'numeric-substring','Extract the actual process result and assert its value, not a numeric substring.')
    const errorIntent=/\b(?:void|Task)\s+\w*(?:Error|Invalid|Unsupported|DivisionByZero|Overflow|NonNumeric|EndOfInput|ReturnsNonZero)\w*\s*\(/i.test(scenarioBody)
    if(!errorIntent)continue
    // Recognize writer/alias output assertions. Mere nonemptiness, a nonzero
    // exit code or absence of a success value also accept a prompt-only output.
    const writers=[...scenarioBody.matchAll(/\b(?:var|StringWriter)\s+(\w+)\s*=\s*new\s+(?:System\.IO\.)?StringWriter\s*\(/g)].map(m=>m[1])
    const meaningful=expr=>{
      const e=expr.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&').replace(/\\\./g,'\\s*\\.\\s*')
      const literal='"(?:\\\\.|[^"\\\\])*[A-Za-z\\u00C0-\\uFFFF](?:\\\\.|[^"\\\\])*"'
      // A positive expected-value assertion may refer to a variable. Its
      // semantic meaning is independently checked by Testing/Reviewing.
      const expected='(?:'+literal+'|[A-Za-z_]\\w*)'
      return [
        e+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*(?:Be|Contain|StartWith|EndWith|Match|MatchRegex)\\s*\\(\\s*'+expected,
        'StringAssert\\s*\\.\\s*(?:Contains|StartsWith|Matches)\\s*\\(\\s*(?:'+e+'\\s*,\\s*'+expected+'|'+expected+'\\s*,\\s*'+e+')',
        'Assert\\s*\\.\\s*IsTrue\\s*\\(\\s*'+e+'\\s*\\.\\s*Contains\\s*\\(\\s*'+expected,
        'Assert\\s*\\.\\s*AreEqual\\s*\\(\\s*'+expected+'\\s*,\\s*'+e,
        'Assert\\s*\\.\\s*That\\s*\\(\\s*'+e+'\\s*,\\s*(?:Does\\.Contain|Is\\.EqualTo)\\s*\\(\\s*'+expected
      ].some(p=>new RegExp(p,'i').test(scenarioBody))
    }
    const explicitError=[task?.objective??'',...(task?.requirements??[]).map(r=>[r.quote,r.description,r.expected].join(' ')),...(task?.criteria??[]).map(c=>c.desc??'')].join('\n')
    if(/\b(?:error\s+(?:message|content|diagnostic)|diagnostic\s+(?:message|content)|(?:print|display|report|write)\w*\s+(?:a\s+)?(?:clear\s+)?error)\b/i.test(explicitError)){
      const observedText=[...captured.map(c=>({name:c.name,index:c.index,readEnd:c.readEnd})),...processText.map(m=>({name:m[1],index:m.index,readEnd:m.index+m[0].length}))]
      const exactContract=/\b(?:exact\s+(?:error|diagnostic|message|text|wording|output)|verbatim|byte.for.byte)\b/i.test(explicitError)
      for(const {name,index,readEnd} of observedText){
        const tail=scenarioBody.slice(readEnd)
        const exact=new RegExp('\\b'+name+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*Be\\s*\\(\\s*"([^"\\\\\\r\\n]+)"').exec(tail)
        if(exact&&!exactContract&&!explicitError.includes(exact[1])&&/\s/.test(exact[1].trim()))add({index:start+readEnd+exact.index},'exact-error-wording','Assert the error meaning or documented error signal; full literal output equality is not required by the contract.')
        if(processText.some(m=>m[1]===name)&&new RegExp('\\b'+name+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*(?:NotBeEmpty|NotBeNullOrWhiteSpace|NotContain)\\s*\\(').test(tail)&&!observedText.some(c=>meaningful(c.name)))add({index:start+index},'missing-observable-error','Process output must establish the actual requested error, not merely nonempty text or absent success.')
      }
      // Inspect all captured streams together: stderr may carry the real
      // diagnostic while stdout legitimately contains prompts.
      const weak=captured.some(c=>new RegExp('\\b'+c.name+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*(?:NotBeEmpty|NotBeNullOrWhiteSpace|NotContain)\\s*\\(').test(scenarioBody.slice(c.readEnd)))
      if(weak&&!captured.some(c=>meaningful(c.name)))add({index:start+captured[0].index},'missing-observable-error','The required error diagnostic is not established by nonempty output, nonzero exit code or absence of an unhandled exception. Assert meaningful error content on the contract-defined output stream; no exact wording unless required.')
    }
    for(const helper of captureMethods.filter(m=>m.returnsText)){
      for(const m of scenarioBody.matchAll(new RegExp('\\b(?:var|string|String)\\s+(\\w+)\\s*=\\s*'+helper.name+'\\s*\\(','g'))){
        const output=m[1]
        const weak=new RegExp('\\b'+output+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*(?:NotBeEmpty|NotBeNullOrWhiteSpace|NotContain)\\s*\\(')
        if(weak.test(scenarioBody)&&!meaningful(output))add({index:start+m.index},'missing-observable-error','Captured console text must establish the actual error condition; prompts alone must not satisfy the test. Assert meaningful error content or a documented error signal, not an exact message unless required.')
      }
    }
    for(const writer of writers){
      const aliases=[...scenarioBody.matchAll(new RegExp('\\b(?:var|string|String)\\s+(\\w+)\\s*=\\s*'+writer+'\\.ToString\\s*\\(\\s*\\)','g'))].map(m=>m[1])
      const lines=[...scenarioBody.matchAll(new RegExp('\\b(?:var|string\\[\\])\\s+(\\w+)\\s*=\\s*'+writer+'\\.ToString\\s*\\(\\s*\\)\\.Split\\s*\\(','g'))].map(m=>m[1])
      const exprs=[writer+'.ToString()',...aliases,...lines]
      const observed=exprs.some(e=>scenarioBody.includes(e))
      const weak=exprs.some(e=>{const re=e.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&');return new RegExp(re+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*(?:NotBeEmpty|NotBeNullOrWhiteSpace|NotContain)\\s*\\(|Assert\\s*\\.\\s*IsFalse\\s*\\(\\s*'+re+'\\s*\\.\\s*Contains\\s*\\(','i').test(scenarioBody)})
      // Only recognized weak assertions are hard findings; unknown helper
      // or custom assertions are left to the semantic review.
      if(observed&&weak&&!exprs.some(meaningful))add({index:start},'missing-observable-error','Assert the documented error content, not only nonempty output, absence of a result or an exit code; prompts alone must not pass.')
    }
    // Recognize the console helper tuple idiom without treating arbitrary
    // tuple outputs as text. A helper must visibly return writer.ToString().
    const helper=/\b(?:private|public|internal)\s+(?:static\s+)?\(\s*int\s+\w+\s*,\s*string\s+\w+\s*\)\s+(\w+)\s*\([^)]*\)\s*\{[^{}]*\breturn\s*\([^;]*\.ToString\s*\(\s*\)\s*\)\s*;/g
    const textHelpers=[...code.matchAll(helper)].map(m=>m[1])
    for(const m of scenarioBody.matchAll(/\bvar\s*\(\s*\w+\s*,\s*(\w+)\s*\)\s*=\s*(\w+)\s*\(/g)){
      if(!textHelpers.includes(m[2]))continue
      const output=m[1],weak=new RegExp('(?:Assert\\s*\\.\\s*IsFalse\\s*\\(\\s*string\\.IsNullOrWhiteSpace\\s*\\(\\s*'+output+'\\s*\\)|Assert\\s*\\.\\s*IsTrue\\s*\\(\\s*!string\\.IsNullOrWhiteSpace\\s*\\(\\s*'+output+'\\s*\\)|'+output+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*NotBe(?:Empty|NullOrWhiteSpace)\\s*\\()','i')
      if(weak.test(scenarioBody)&&!meaningful(output))add({index:start+m.index},'missing-observable-error','Console helper returns captured text; assert the specific error content rather than nonempty output alone.')
      if(/\b(?:void|Task)\s+\w*Overflow\w*\s*\(/i.test(scenarioBody)&&/\bdecimal\b/i.test(scenarioBody)){
        // Obvious out-of-range decimal literals in arithmetic scenarios are
        // parsing failures, not overflow of two representable operands.
        const input=new RegExp('\\b'+m[2]+'\\s*\\(\\s*"\\s*([+-]?\\d+)\\s*([+*/-])\\s*([+-]?\\d+)\\s*"').exec(scenarioBody)
        if(input&&[input[1],input[3]].some(n=>{const x=BigInt(n);return x>79228162514264337593543950335n||x< -79228162514264337593543950335n}))add({index:start+m.index},'overflow-tests-parsing','Operand exceeds decimal range before calculation. Use two representable operands and an operation that overflows; keep input-range rejection as a separate scenario if required.')
      }
    }
    // A common console helper returns (exit code, captured text/lines).
    // Detect discarded output or exit-code-only tests, but only for helpers
    // whose actual source establishes output capture.
    const captureHelpers=[...code.matchAll(/\b(?:private|public|internal)\s+(?:static\s+)?\(\s*int\s+\w+\s*,\s*string(?:\[\])?\s+\w+\s*\)\s+(\w+)\s*\([^)]*\)\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)]
      .filter(m=>/\bnew\s+(?:System\.IO\.)?StringWriter\s*\(/.test(m[2])&&/\.ToString\s*\(\s*\)/.test(m[2])&&/\breturn\s*\(/.test(m[2])).map(m=>m[1])
    for(const m of scenarioBody.matchAll(/\bvar\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)\s*=\s*(\w+)\s*\(/g)){
      if(!captureHelpers.includes(m[3]))continue
      const exit=m[1],output=m[2]
      const exitAssert=new RegExp('\\bAssert\\s*\\.\\s*(?:AreNotEqual|NotEqual)\\s*\\(\\s*0\\s*,\\s*'+exit+'\\b|\\b'+exit+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*NotBe\\s*\\(\\s*0\\b').test(scenarioBody)
      const outputAssertion=output!=='_'&&(meaningful(output)||new RegExp('\\bCollectionAssert\\s*\\.\\s*Contains\\s*\\(\\s*'+output+'\\s*,\\s*(?:"[^"]*[A-Za-z\\u00C0-\\uFFFF][^"]*"|[A-Za-z_]\\w*)').test(scenarioBody))
      if(exitAssert&&!outputAssertion)add({index:start+m.index},'exit-code-only-error','Assert the actual diagnostic content as well as the failure exit code. Captured output must not be discarded or checked only for nonemptiness.')
    }
    if(/\b(?:void|Task)\s+\w*(?:PrintsError|WritesError|DisplaysError|ReportsError|ErrorMessage)\w*\s*\(/i.test(scenarioBody)){
      const weakOutputs=[...scenarioBody.matchAll(/\b(\w+\.(?:StandardOutput|StandardError))\s*\.\s*Should\s*\(\s*\)\s*\.\s*(?:NotBeEmpty|NotBeNullOrWhiteSpace)\s*\(/g)]
      for(const m of weakOutputs){
        const receiver=m[1].split('.')[0]
        if(!meaningful(receiver+'.StandardOutput')&&!meaningful(receiver+'.StandardError'))add({index:start+m.index},'missing-observable-error','Nonempty output accepts prompts without the requested error. Assert the actual error content or contract-defined error signal, not arbitrary exact wording.')
      }
    }
    const weak=/\bAssert\s*\.\s*IsNotNull\s*\(\s*(\w+\.Error)\s*[,)]/.exec(scenarioBody)
    if(weak&&!meaningful(weak[1])&&!new RegExp('(?:Assert\\s*\\.\\s*IsFalse\\s*\\(\\s*|Assert\\s*\\.\\s*IsTrue\\s*\\(\\s*!)string\\.IsNullOrWhiteSpace\\s*\\(\\s*'+weak[1].replace('.','\\.'),'i').test(scenarioBody))
      add({index:start+weak.index},'empty-error-message','A non-null string can still be empty. Assert a nonblank meaningful diagnostic when error reporting is required.')
  }
  // Narrow, source-backed console assertion checks. A string[] produced by
  // Split is not a string: Contain("Invalid") tests whole-element equality.
  // Do not guess arbitrary collection types or reject exact full messages.
  for(const {start,body} of sections){
    if(!tests.length)continue
    const scenario=body.split(/\n\s*(?:private|internal|public)\s+(?:sealed\s+)?class\s+/)[0]
    if(/\b(?:void|Task)\s+\w*(?:ErrorMessage|ErrorOutput|WritesError|ReportsError)\w*\s*\(/i.test(scenario)){
      for(const binding of scenario.matchAll(/\b(?:var|string\s*\[\s*\])\s+(\w+)\s*=\s*\w+\.ToString\s*\(\s*\)\s*\.Split\s*\([^;]*\)\s*;/g)){
        const alias=binding[1]
        const assertion=new RegExp('\\b'+alias+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*Contain\\s*\\(\\s*"((?:Invalid|Error|Unsupported|Overflow|zero|exception))"\\s*\\)\\s*;','gi')
        for(const match of scenario.slice(binding.index+binding[0].length).matchAll(assertion))
          add({index:start+binding.index+binding[0].length+match.index},'error-line-membership','Split returns a string collection. Contain("'+match[1]+'") demands a whole line equal to that single word, not a diagnostic containing it. Check the specific required error phrase with a line predicate and appropriate ordinal comparison; if an exact single-word message is explicitly required, make the exact equality predicate intentional. Do not weaken to prompt-only or generic nonempty output.')
      }
    }
    const prompt=/\b(?:void|Task)\s+\w*Prompt\w*(?:Before|Order)\w*\s*\(/i.test(scenario)
    if(prompt){
      const counts=[...scenario.matchAll(/\b(\w+)\.(\w+)\.Should\s*\(\s*\)\s*\.HaveCount\s*\(\s*(\d+)\s*\)/g)]
      for(const count of counts){
        const prefix=count[1]+'.'+count[2],escaped=prefix.replaceAll('.','\\.')
        const checks=[...scenario.matchAll(new RegExp(escaped+'\\s*\\[\\s*(\\d+)\\s*\\]\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*NotBeNullOrWhiteSpace\\s*\\(\\s*\\)\\s*;','g'))]
        if(Number(count[3])>=2&&Number(count[3])<=20&&new Set(checks.map(m=>m[1])).size===Number(count[3])&&!new RegExp(escaped+'\\s*\\[\\s*\\d+\\s*\\]\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*(?:Contain|EndWith|Be|StartWith)\\s*\\(').test(scenario))
          add({index:start+checks[0].index},'prompt-snapshots-nonblank','Nonblank snapshots plus the read count do not prove that each prompt preceded its own read. Assert the specific prompt in each snapshot and the absence of later prompts, or assert the newly appended text between successive snapshots. Retain the exact read count.')
      }
    }
  }
  // A reader's privately allocated writer cannot observe the actual CLI
  // output unless that writer is exposed or passed to the application.
  for(const declaration of code.matchAll(/\bclass\s+(\w+)\s*:\s*(?:System\.IO\.)?StringReader\b/g)){
    const body=code.slice(declaration.index)
    if(!/\boverride\s+string\??\s+ReadLine\s*\(/.test(body))continue
    for(const field of body.matchAll(/\bprivate\s+(?:readonly\s+)?(?:System\.IO\.)?StringWriter\s+(\w+)\s*(?:;|=\s*new\s+(?:System\.IO\.)?StringWriter\s*\()/g)){
      const name=field[1],references=[...code.matchAll(new RegExp('\\b'+name+'\\b','g'))]
      const allocated=new RegExp('\\b'+name+'\\s*=\\s*new\\s+(?:System\\.IO\\.)?StringWriter\\s*\\(').test(body)
      const snapshots=[...body.matchAll(new RegExp('\\b'+name+'\\s*\\.\\s*ToString\\s*\\(','g'))]
      // Only report the narrow, proven isolated-field idiom. If another
      // reference could expose the writer, leave the question to review.
      if(allocated&&snapshots.length&&references.length===snapshots.length+(/=/.test(field[0])?1:2))
        add({index:declaration.index+field.index},'isolated-prompt-writer','The reader snapshots its own private StringWriter, not the writer supplied to the application. Inject and share the same writer; assert each actual prompt before reading.')
    }
  }
  // Skipping null operands in a list shifts later inputs into the missing
  // position, so a supposedly EOF-at-first/second test reads the wrong data.
  if(/\b(?:void|Task)\s+\w*(?:End_?Of_?Input|EOF)\w*\s*\(/i.test(code)){
    const skips=[...code.matchAll(/\bif\s*\(\s*(\w+)\s+is\s+not\s+null\s*\)\s*(\w+)\.Add\s*\(\s*\1\s*\)\s*;/g)]
    for(const list of new Set(skips.map(m=>m[2]))){
      const matches=skips.filter(m=>m[2]===list)
      if(matches.length>=2&&new RegExp('new\\s+(?:System\\.IO\\.)?StringReader\\s*\\(\\s*string\\.Join\\s*\\([^;]*,\\s*'+list+'\\s*\\)').test(code))
        add(matches[0],'shifted-eof-input','Skipping null input elements shifts subsequent values. Stop the input stream at the first missing value; EOF scenarios must use only preceding lines.')
    }
  }
  // A prompt-order test can pass vacuously if its assertions exist only
  // inside the reader callback. Recognize the narrow exit-code-only idiom
  // from the archived session, not arbitrary custom assertion frameworks.
  for(const {start,body} of sections){
    const method=/\b(?:void|Task)\s+(\w*(?:Prompt\w*(?:Before|Order)|(?:Before|Order)\w*Prompt)\w*)\s*\([^)]*\)\s*\{/.exec(body)
    if(!method)continue
    const testBody=body.slice(method.index+method[0].length).split(/\r?\n\s*\}/)[0]
    const reader=/\bvar\s+(\w+)\s*=\s*new\s+(\w*Reader)\s*\(/.exec(testBody)
    if(!reader||reader[2]==='StringReader')continue
    const call=new RegExp('\\bvar\\s+(\\w+)\\s*=\\s*[\\w:.]+\\.Run\\s*\\(\\s*'+reader[1]+'\\s*,\\s*\\w+\\s*\\)\\s*;').exec(testBody)
    if(!call)continue
    const after=testBody.slice(call.index+call[0].length)
    const assertions=[...after.matchAll(/\bAssert\s*\.\s*\w+\s*\([^;]*\)\s*;/g)]
    if(assertions.length===1&&new RegExp('^Assert\\s*\\.\\s*AreEqual\\s*\\(\\s*0\\s*,\\s*'+call[1]+'\\s*\\)\\s*;$').test(assertions[0][0]))
      add({index:start+method.index},'vacuous-prompt-order','A reader callback cannot prove prompt order when no reads occur. After Run, assert the exact required read count or complete ordered input trace and the actual result, in addition to the exit code.')
  }
    }
  }
}
