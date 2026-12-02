// Run as a file, not -e: PowerShell 5.1 native quoting and GUI launch
// races must not affect this host-owned qualification entry point.
const {pathToFileURL}=require('node:url')
const {join}=require('node:path')
;(async()=>{
  const [base,packageRoot,dotnet,nodeExecutable,mode]=process.argv.slice(2)
  if(process.argv.length!==7||!['desktop-asar','package-directory'].includes(mode))throw Error('invalid ACL pilot arguments')
  const {runAclPilot}=await import(pathToFileURL(join(__dirname,'acl-worker.mjs')).href)
  await runAclPilot({base,packageRoot,dotnet,nodeExecutable,desktopAsar:mode==='desktop-asar',load:entry=>require(entry)})
})().catch(error=>{console.error(error.stack??String(error));process.exitCode=1})
