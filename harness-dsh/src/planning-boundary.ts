// Explicit continuation commands are interpreted only from a direct user event.
export function continuation(pending, request) {
  const reply=request.trim()
  const match=/^(APPROVE|CANCEL|REJECT|ANSWER|REVISE) ([a-f0-9-]{36})(?:\s+([\s\S]+))?$/.exec(reply)
  if(!match) {
    if(pending)return {action:'waiting'}
    if(/^(APPROVE|CANCEL|REJECT|ANSWER|REVISE)(?:\s|$)/.test(reply))return {action:'invalid'}
    return {action:'new'}
  }
  if(!pending||match[2]!==pending.token)return {action:'invalid'}
  const [,command,,body]=match
  if(['CANCEL','REJECT'].includes(command)&&!body)return {action:'cancel'}
  if(pending.kind==='approval'&&command==='APPROVE'&&!body)return {action:'approve'}
  if(pending.kind==='approval'&&command==='REVISE'&&body?.trim())return {action:'revise',text:body.trim()}
  if(pending.kind==='clarification'&&command==='ANSWER'&&body?.trim())return {action:'answer',text:body.trim()}
  return {action:'invalid'}
}

export function validateQuestions(raw) {
  if(!raw||!Array.isArray(raw.tasks))throw Error('planning must return tasks array')
  const questions=raw.questions===undefined?[]:raw.questions
  if(!Array.isArray(questions)||questions.length>10||questions.some(q=>typeof q!=='string'||!q.trim()||q.length>2000))throw Error('invalid planning questions')
  if(questions.length&&raw.tasks.length)throw Error('planning cannot return both tasks and clarification')
  return questions
}
