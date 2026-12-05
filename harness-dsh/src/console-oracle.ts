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
