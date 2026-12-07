// Bounded C# idioms, not a general C# dataflow analyzer.
export function capturedConsoleStrings(scenario){
  const result=[]
  for(const m of scenario.matchAll(/\b(?:var|MemoryStream|Stream)\s+(\w+)\s*=\s*new\s+(?:System\.IO\.)?MemoryStream\s*\(\s*\)\s*;/g)){
    const stream=m[1],tail=scenario.slice(m.index+m[0].length)
    const redirect=new RegExp('\\bConsole\\s*\\.\\s*Set(?:Out|Error)\\s*\\(\\s*new\\s+(?:System\\.IO\\.)?StreamWriter\\s*\\(\\s*'+stream+'\\s*\\)(?:\\s*\\{[^{}]*\\})?\\s*\\)\\s*;').exec(tail)
    if(!redirect)continue
    for(const read of tail.matchAll(new RegExp('\\b(?:var|string|String)\\s+(\\w+)\\s*=\\s*new\\s+(?:System\\.IO\\.)?StreamReader\\s*\\(\\s*'+stream+'\\s*\\)\\s*\\.\\s*ReadToEnd\\s*\\(\\s*\\)\\s*;','g'))){
      if(read.index<=redirect.index)continue
      const between=tail.slice(redirect.index+redirect[0].length,read.index)
      if(new RegExp('\\b'+stream+'\\s*=|\\bConsole\\s*\\.\\s*Set(?:Out|Error)\\s*\\(').test(between))continue
      result.push({name:read[1],index:m.index+m[0].length+read.index,redirectIndex:m.index+m[0].length+redirect.index,readEnd:m.index+m[0].length+read.index+read[0].length})
    }
  }
  // A captured StringWriter yields a string as well; don't infer arbitrary
  // collection membership or a helper by its variable name.
  for(const m of scenario.matchAll(/\b(?:var|StringWriter)\s+(\w+)\s*=\s*new\s+(?:System\.IO\.)?StringWriter\s*\(\s*\)\s*;/g)){
    const tail=scenario.slice(m.index+m[0].length),writer=m[1]
    const redirect=new RegExp('\\bConsole\\s*\\.\\s*Set(?:Out|Error)\\s*\\(\\s*'+writer+'\\s*\\)\\s*;').exec(tail)
    if(!redirect)continue
    for(const read of tail.matchAll(new RegExp('\\b(?:var|string|String)\\s+(\\w+)\\s*=\\s*'+writer+'\\s*\\.\\s*ToString\\s*\\(\\s*\\)\\s*;','g'))){
      if(read.index<=redirect.index)continue
      const between=tail.slice(redirect.index+redirect[0].length,read.index)
      if(new RegExp('\\b'+writer+'\\s*=|\\bConsole\\s*\\.\\s*Set(?:Out|Error)\\s*\\(').test(between))continue
      result.push({name:read[1],index:m.index+m[0].length+read.index,redirectIndex:m.index+m[0].length+redirect.index,readEnd:m.index+m[0].length+read.index+read[0].length})
    }
  }
  return result
}


// Narrow NUnit idiom: all literal TestCase rows provide a numeric string for
// the same parameter, and a local StringWriter is the source of the asserted
// string. Do not infer numeric semantics from a variable name alone.
export function numericStringWriterAssertions(code){
  const findings=[]
  const methods=/(?:^\s*\[(?:(?:NUnit\.Framework\.)?TestCase)(?:Attribute)?\s*\([^\]\r\n]*\)\s*\]\s*[\r\n]+)+\s*(?:public|internal|private)\s+(?:async\s+)?(?:void|Task)\s+\w+\s*\(([^()\r\n]*)\)\s*\{/gm
  for(const method of code.matchAll(methods)){
    const header=method[0],params=method[1].split(',').map(p=>/^\s*string\s+([A-Za-z_]\w*)\s*$/.exec(p)?.[1])
    if(!params.length||params.some(p=>!p))continue
    const rows=[]
    for(const attr of header.matchAll(/\bTestCase(?:Attribute)?\s*\(([^()\r\n]*)\)\s*\]/g)){
      if(!/^\s*"[^"\\\r\n]*"(?:\s*,\s*"[^"\\\r\n]*")*\s*$/.test(attr[1])){rows.length=0;break}
      rows.push([...attr[1].matchAll(/"([^"\\\r\n]*)"/g)].map(x=>x[1]))
    }
    if(!rows.length||rows.some(r=>r.length!==params.length))continue
    const numeric=new Set(params.filter((_,i)=>rows.every(row=>/^[+-]?\d+(?:[.,]\d+)?$/.test(row[i]))))
    const start=method.index+header.length
    const body=code.slice(start).split(/^\s*\[|^\s*(?:public|private|internal|protected)\s+/m)[0]
    const writers=[...body.matchAll(/\b(?:var|StringWriter)\s+(\w+)\s*=\s*new\s+(?:System\.IO\.)?StringWriter\s*\(\s*\)\s*;/g)]
    for(const writer of writers){
      const tail=body.slice(writer.index+writer[0].length)
      const aliases=new RegExp('\\b(?:var|string|String)\\s+(\\w+)\\s*=\\s*'+writer[1]+'\\s*\\.\\s*ToString\\s*\\(\\s*\\)\\s*;','g')
      for(const alias of tail.matchAll(aliases)){
        const after=tail.slice(alias.index+alias[0].length)
        if(new RegExp('\\b'+alias[1]+'\\s*=(?!=)').test(after))continue
        for(const match of after.matchAll(new RegExp('\\b'+alias[1]+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*Contain\\s*\\(\\s*(\\w+)\\s*[,)]','g'))){
          if(numeric.has(match[1]))findings.push({index:start+writer.index+writer[0].length+alias.index+alias[0].length+match.index})
        }
      }
    }
  }
  return findings
}
