import {resolve,relative,isAbsolute,sep} from 'node:path'
// Root-scoped local discovery only. The native sandbox remains responsible
// for OS-level protection, including recursive descent/reparse-point races.
export function workspaceDiscoveryIssue(root,cwd,name,args,validatePath){
  if(!['read','read_image','grep','glob','lsp'].includes(name))return null
  const field=['read','read_image','lsp'].includes(name)?'file_path':'path',raw=name==='lsp'?args?.[field]:args?.[field]??cwd
  if(typeof raw!=='string'||!raw.trim()||/[\0\r\n]/.test(raw))return 'Local discovery requires a valid workspace path.'
  try{
    const full=resolve(cwd,raw),rel=relative(root,full)
    if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))return 'Local discovery outside the workspace is not allowed: '+raw
    if(rel)validatePath(full)
    else if(['read','read_image','lsp'].includes(name))return 'Read an actual assigned file, not the workspace root.'
    if(name==='glob'){
      const pattern=args?.pattern
      if(typeof pattern==='string'&&(/^(?:[\\/]|[A-Za-z]:|~)|(?:^|[\\/])\.\.(?:[\\/]|$)|[\0\r\n]/.test(pattern)))return 'Glob patterns must be workspace-relative and cannot traverse parent directories.'
    }
    return null
  }catch{return 'Local discovery path is protected, invalid or outside the workspace: '+raw}
}
