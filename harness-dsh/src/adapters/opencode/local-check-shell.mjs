// Only trusted Host-generated runner commands reach this transport.
// Windows descendant cleanup remains owned by the shared native Job Object helper.
import { spawn } from 'node:child_process'
import { resolve,join } from 'node:path'
import { realpathSync } from 'node:fs'

export function createLocalCheckShell(root,{platform=process.platform,launch=spawn}={}){
  const canonical=realpathSync.native(root)
  return {
    resolve(request){
      if(platform!=='win32')throw Error('OpenCode trusted .NET transport currently requires Windows x64')
      if(realpathSync.native(request.workdir)!==canonical||typeof request.command!=='string'||!Number.isFinite(request.timeoutMs)||request.timeoutMs<=0||!request.signal)throw Error('invalid trusted runner request')
      return {...request}
    },
    async execute(spec){
      const result=new Promise((done,reject)=>{
        if(spec.signal.aborted){done({exitCode:null,aborted:true,stdout:{text:''},stderr:{text:''}});return}
        const powershell=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
        const encoded=Buffer.from(spec.command,'utf16le').toString('base64')
        const child=launch(powershell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded],{cwd:canonical,windowsHide:true,stdio:['ignore','pipe','pipe'],shell:false})
        const max=spec.stdoutMaxBytes??256*1024
        const stream=()=>({chunks:[],size:0,truncated:false})
        const out=stream(),err=stream()
        let aborted=false,timedOut=false,timer
        const capture=(s,b)=>{const rest=Math.max(0,max-s.size);s.chunks.push(b.subarray(0,rest));s.size+=Math.min(rest,b.length);if(b.length>rest)s.truncated=true}
        const stop=()=>{aborted=true;child.kill()}
        const clean=()=>{clearTimeout(timer);spec.signal.removeEventListener('abort',stop)}
        const format=s=>({text:Buffer.concat(s.chunks).toString('utf8'),truncated:s.truncated})
        child.stdout.on('data',b=>capture(out,b));child.stderr.on('data',b=>capture(err,b))
        child.once('error',e=>{clean();reject(e)})
        child.once('close',(code,signal)=>{clean();done({exitCode:code,signal,aborted,timedOut,stdout:format(out),stderr:format(err)})})
        spec.signal.addEventListener('abort',stop,{once:true})
        if(spec.signal.aborted)stop()
        // onExpiry none is reserved by executeWindowsJob: its own watchdog
        // writes the cancellation marker BEFORE it aborts the outer shell.
        if(spec.onExpiry!=='none')timer=setTimeout(()=>{timedOut=true;child.kill()},spec.timeoutMs)
      })
      return {result:()=>result}
    }
  }
}
