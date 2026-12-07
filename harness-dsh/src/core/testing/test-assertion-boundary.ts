// Bounded lexical inspection, not a compiler or symbol binder.
export function assertionMethodRanges(source){
  if(typeof source!=='string'||source.length>2*1024*1024)return []
  const code=source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,m=>m.replace(/[^\r\n]/g,' '))
  const result=[]
  const decl=/\b(?:public|internal|private|protected|static)\s+(?:(?:static|async|virtual|override|sealed|new|unsafe|partial)\s+)*(?:[\w.:]+(?:<[^;{}()]+>)?(?:\[\])?\??|\([^;{}()]+\))\s+(\w+)(?:<[^;{}()]+>)?\s*\([^;{}]*?\)\s*(?:\{|=>)/g
  for(const m of code.matchAll(decl)){
    const attrs=/(?:\[[^\]]*\]\s*)+$/.exec(code.slice(0,m.index))?.[0]??''
    const test=/\[\s*(?:(?:global::)?NUnit\.Framework\.)?(?:Test|TestCase|TestCaseSource|Theory|Fact|TestMethod|DataTestMethod)(?:Attribute)?(?:\s*[(\],])/.test(attrs)
    const bodyStart=m.index+m[0].length
    let end=bodyStart
    if(m[0].endsWith('{')){
      let depth=1
      for(;end<code.length&&depth;end++){if(code[end]==='{')depth++;else if(code[end]==='}')depth--}
      if(depth)continue
    }else{end=code.indexOf(';',bodyStart);if(end<0)continue;end++}
    result.push({name:m[1],test,bodyStart,end,firstLine:code.slice(0,m.index).split('\n').length,lastLine:code.slice(0,end-1).split('\n').length,body:code.slice(bodyStart,end)})
  }
  return result
}
export function assertionOwner(source,line){
  const ranges=assertionMethodRanges(source).filter(r=>r.firstLine<=line&&line<=r.lastLine)
  return ranges.length===1?(ranges[0].test?'test':'helper'):'unknown'
}
export function helperAssertionFindings(source){
  const result=[]
  for(const r of assertionMethodRanges(source)){
    if(!r.test)for(const m of r.body.matchAll(/\.\s*Should\s*\(\s*\)|\b(?:FluentActions|AssertionScope|Execute\.Assertion)\b/g))
      result.push({index:r.bodyStart+m.index,kind:'assertion-in-test-helper',detail:'FluentAssertions only in actual tests, not setup/teardown/helper '+r.name+'. Return observations. On infrastructure failure throw System.Exception with diagnostic.'})
    for(const m of r.body.matchAll(/\b(\w+)\.Standard(?:Output|Error)\b/g)){
      const start=new RegExp('\\b'+m[1]+'\\.Start\\s*\\(').exec(r.body)
      if(start&&m.index<start.index)result.push({index:r.bodyStart+m.index,kind:'process-read-before-start',detail:'Start process before reading redirected streams; throw Exception for infrastructure faults.'})
    }
  }
  return result
}


export function productionAssertionFindings(path,source){
  if(typeof source!=='string')return []
  const clean=source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|<!--[\s\S]*?-->/g,' ')
  const used=/\.cs$/i.test(path)?/\busing\s+(?:static\s+|\w+\s*=\s*)?(?:global::)?FluentAssertions\b|\bFluentAssertions\.(?:Execution|Primitives|FluentActions)\b/.test(clean):
    /\.csproj$/i.test(path)&&/<PackageReference\b[^>]*\bInclude\s*=\s*["']FluentAssertions(?:\.[^"']*)?["']/i.test(clean)
  return used?[{path,reason:'FluentAssertions belongs only to test methods, never production source or dependencies',repairable:/\.cs$/i.test(path)}]:[]
}
