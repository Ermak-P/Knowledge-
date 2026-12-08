// Narrow lexical checks for explicitly extensible registries. Do not turn
// every collection cardinality assertion into a defect.
export function extensionContract(task){
  const text=[task?.objective,task?.context,...(task?.requirements??[]).flatMap(r=>[r.quote,r.description]),...(task?.criteria??[]).map(c=>c.desc)].filter(Boolean).join('\n')
  const extensible=/(?:extensib|add(?:ing)?\s+(?:a\s+)?(?:new|additional)\s+operation|extend\b[\s\S]{0,160}\boperation|расширяем|расширь|добав(?:ь|ление)\s+нов)/iu.test(text)
  const explicitExact=/(?:exactly|only)\s+(?:\d+|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:registered\s+)?operations\b/i.test(text)&&!/\b(?:initially|initial|extensible|extensibility)\b/i.test(text)
  const futureSymbols=[...text.matchAll(/(?:such as|for example|e\.g\.|adding the|add(?:ing)?(?: a)? new operation)[^.\r\n]{0,100}?\(([+*/%^&|@#~-])\)/gi)].map(m=>m[1])
  const explicitSymbols=[...text.matchAll(/\b(?:add(?:ing)?|new)\s+(?:the\s+|a\s+)?[^.\r\n]{0,70}?\(([+*/%^&|@#~-])\)\s*(?:operation)?/gi)].map(m=>m[1])
  return {enabled:extensible&&!explicitExact,symbols:[...new Set([...futureSymbols,...explicitSymbols])]}
}
export function extensionTestFindings(source,task){
  const contract=extensionContract(task)
  if(!contract.enabled)return []
  const code=source.replace(/@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,m=>m.startsWith('//')||m.startsWith('/*')?m.replace(/[^\r\n]/g,' '):m)
  const out=[]
  const add=(index,kind,detail)=>out.push({index,kind,detail})
  // Require actual operation symbol projection to avoid false positives on
  // unrelated arrays, and a literal expected set/count.
  for(const m of code.matchAll(/\b(?:var|char\[\])\s+(\w+)\s*=\s*[^;\r\n]*\b(?:Operations|RegisteredOperations)\s*\.\s*Select\s*\(\s*\w+\s*=>\s*\w+\.Symbol\s*\)[^;]*;/g)){
    const name=m[1],tail=code.slice(m.index+m[0].length).split(/\r?\n\s*\}/)[0],start=m.index+m[0].length
    const exact=new RegExp('\\b'+name+'\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*(?:BeEquivalentTo|Equal)\\s*\\(\\s*new\\s*(?:char\\s*)?\\[\\s*\\]\\s*\\{[^}]+\\}','g')
    for(const x of tail.matchAll(exact))add(start+x.index,'extension-closed-registry','An exact set of registered symbols rejects legitimate extensions. Verify required symbols are present and uniquely registered; verify the actual operation behavior independently.')
    const count=new RegExp('\\b'+name+'\\s*\\.\\s*(?:Distinct\\s*\\(\\s*\\)\\s*\\.\\s*)?Count\\s*\\(\\s*\\)\\s*\\.\\s*Should\\s*\\(\\s*\\)\\s*\\.\\s*Be\\s*\\(\\s*\\d+\\s*\\)','g')
    for(const x of tail.matchAll(count))add(start+x.index,'extension-fixed-count','A fixed registry count rejects valid additional operations. Verify uniqueness by comparing total and distinct counts or OnlyHaveUniqueItems, plus required membership.')
  }
  // Deliberately narrow: named unsupported-operator tests whose literal
  // binary expression uses an explicitly requested future/new symbol.
  for(const m of code.matchAll(/\b(?:void|Task)\s+\w*(?:Unsupported|Unknown|Unrecognized)\w*(?:Operator|Operation)\w*\s*\([^)]*\)\s*\{([\s\S]*?)(?=\n\s*\})/gi)){
    for(const x of m[1].matchAll(/"[-+]?\d+(?:\.\d+)?\s*([+*/%^&|@#~-])\s*[-+]?\d+(?:\.\d+)?"/g)){
      if(contract.symbols.includes(x[1]))add(m.index+m[0].indexOf(m[1])+x.index,'extension-future-symbol','Unsupported-operation test uses a symbol explicitly intended for extension: '+x[1]+'. Use a still unsupported symbol for this negative scenario; keep the test identity and coverage.')
    }
  }
  return out
}
