// Reproduce the no-CRT Windows x64 helper with Clang and LLD. Developer-only.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
if(process.argv.length!==3)throw Error('usage: node tools/release/build-dotnet-job-win.mjs <output.exe>')
const output=resolve(process.argv[2]),source=fileURLToPath(new URL('../../src/native/dotnet-job-win.c',import.meta.url))
const cwd=mkdtempSync(join(tmpdir(),'dsh-build-job-'))
const run=(command,args)=>execFileSync(command,args,{cwd,stdio:'inherit',windowsHide:true})
const kernel=['GetCommandLineW','CreateJobObjectW','SetInformationJobObject','InitializeProcThreadAttributeList','UpdateProcThreadAttribute','DeleteProcThreadAttributeList','QueryInformationJobObject','TerminateJobObject','CreateProcessW','ResumeThread','WaitForSingleObject','GetExitCodeProcess','OpenProcess','GetStdHandle','GetCurrentProcess','DuplicateHandle','GetFileAttributesW','GetLastError','CreateFileW','WriteFile','CloseHandle','Sleep','ExitProcess']
try{
  writeFileSync(join(cwd,'kernel32.def'),'LIBRARY KERNEL32.dll\nEXPORTS\n '+kernel.join('\n ')+'\n')
  writeFileSync(join(cwd,'shell32.def'),'LIBRARY SHELL32.dll\nEXPORTS\n CommandLineToArgvW\n')
  for(const name of ['kernel32','shell32'])run('lld-link',['/lib','/def:'+name+'.def','/machine:x64','/out:'+name+'.lib'])
  run('clang',['--target=x86_64-pc-windows-msvc','-std=c11','-Oz','-ffreestanding','-fno-builtin','-fno-stack-protector','-Wall','-Wextra','-Werror','-c',source,'-o','dotnet-job-win.obj'])
  run('lld-link',['/entry:entry','/subsystem:console','/nodefaultlib','/machine:x64','/opt:ref','/opt:icf','/timestamp:0','/out:'+output,'dotnet-job-win.obj','kernel32.lib','shell32.lib'])
  console.log(createHash('sha256').update(readFileSync(output)).digest('hex')+'  '+output)
}finally{rmSync(cwd,{recursive:true,force:true})}
