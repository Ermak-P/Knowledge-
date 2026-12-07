// Produce an independently installable offline OpenCode or Core directory
// from the SAME checked-in source and vendor archives as DSH.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {verifyPortableVerification} from './portable-verification.mjs'
import {buildDesktopGui} from './build-desktop-gui.mjs'
import {stripTypeScriptTypes} from 'node:module'
import {join,resolve,relative,isAbsolute} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../',import.meta.url))
const json=p=>JSON.parse(readFileSync(p,'utf8'))
const digest=(p,algorithm,encoding)=>createHash(algorithm).update(readFileSync(p)).digest(encoding)
const common=['@bpc-oss/dsh-evidence','stalegreen','fast-xml-parser','xstate']
export function commonLock(lock,name,version){
  const packages={},deps={}
  const visit=(dep,optional=false)=>{
    const key='node_modules/'+dep
    if(packages[key])return
    const entry=lock.packages[key]
    if(!entry&&optional)return
    assert(entry,'Missing shared dependency: '+dep)
    assert(!dep.startsWith('@deepseek-ai/')&&!dep.startsWith('@opencode/'),'Core must not depend on host SDK: '+dep)
    assert.match(entry.resolved,/^file:vendor\/[\w.-]+\.tgz$/)
    assert(entry.integrity)
    const {dev,devOptional,...production}=entry
    packages[key]=production
    for(const n of Object.keys(entry.dependencies??{})){
      assert(!lock.packages[key+'/node_modules/'+n],'Nested shared dependency requires explicit packaging support')
      visit(n)
    }
    for(const n of Object.keys(entry.optionalDependencies??{}))visit(n,true)
    // dsh-verification declares DSH peers for its optional plugin entry point.
    // The smoke import below proves whether the library entry point is usable
    // without these peers. Never install an agent SDK in the common package.
  }
  for(const n of common){visit(n);deps[n]=packages['node_modules/'+n].resolved}
  return {name,version,lockfileVersion:3,requires:true,packages:{'':{name,version,dependencies:deps},...packages}}
}
function outside(repo,path){const p=relative(repo,path);return isAbsolute(p)||p==='..'||p.startsWith('..\\')||p.startsWith('../')}
function main(){
  const [target,destination]=process.argv.slice(2)
  assert(['opencode','core'].includes(target)&&destination,'Usage: npm run release:'+target+' -- <directory outside repository>')
  assert(process.env.npm_execpath,'Run this script through npm')
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim()
  assert.equal(git('status','--porcelain','--','.'),'','Commit source changes before release')
  const repo=realpathSync(git('rev-parse','--show-toplevel')),output=resolve(destination)
  assert(outside(repo,output),'Release must be outside repository')
  mkdirSync(output,{recursive:true})
  assert(outside(repo,realpathSync(output)),'Release destination resolves inside repository')
  const manifest=json(join(root,'package.json')),lock=json(join(root,'package-lock.json'))
  const name=target==='core'?'harness-core':'harness-opencode'
  verifyPortableVerification(join(root,'vendor','dsh-verification-1.0.0.tgz'),join(root,'src','core','portable-verification.mjs'))
  const reduced=commonLock(lock,name,manifest.version)
  const final=join(output,name+'-'+manifest.version)
  assert(!existsSync(final),'Release destination already exists')
  const stage=mkdtempSync(join(output,'.'+name+'-'))
  let published=false
  try{
    cpSync(join(root,'src'),join(stage,'src'),{recursive:true})
    cpSync(join(root,'tools'),join(stage,'tools'),{recursive:true})
    rmSync(join(stage,'src','adapters','dsh'),{recursive:true,force:true})
    if(target==='core')rmSync(join(stage,'src','adapters'),{recursive:true,force:true})
    for(const p of ['engineering.ts','index.ts','handoffs.ts','handoff-client.js'])rmSync(join(stage,'src',p),{force:true})
    for(const path of readdirSync(join(stage,'src'),{recursive:true})){
      if(!/\.(?:ts|mjs|js)$/.test(path))continue
      const input=join(stage,'src',path),source=readFileSync(input,'utf8')
      const javascript=(path.endsWith('.ts')?stripTypeScriptTypes(source):source)
        .replace(/((?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)[\"']\.{1,2}\/[^\"']+)\.ts([\"'])/g,'$1.js$2')
      const dest=path.endsWith('.ts')?input.slice(0,-3)+'.js':input
      writeFileSync(dest,javascript)
      if(dest!==input)rmSync(input)
    }
    if(target==='opencode')buildDesktopGui(join(stage,'src','adapters','opencode'),join(stage,'dist','gui-experimental.cjs'))
    mkdirSync(join(stage,'vendor'))
    const sums=new Map(readFileSync(join(root,'vendor','SHA256SUMS'),'utf8').trim().split(/\r?\n/).map(line=>{
      const match=/^([a-f0-9]{64}) {2}([\w.-]+\.tgz)$/.exec(line);assert(match);return [match[2],match[1]]
    }))
    const archives=new Set()
    for(const [key,e] of Object.entries(reduced.packages)){
      if(!key)continue
      const filename=e.resolved.slice('file:vendor/'.length),source=join(root,'vendor',filename)
      assert.equal(digest(source,'sha256','hex'),sums.get(filename),'vendor SHA-256 mismatch')
      assert.equal('sha512-'+digest(source,'sha512','base64'),e.integrity,'vendor integrity mismatch')
      if(!archives.has(filename)){cpSync(source,join(stage,'vendor',filename));archives.add(filename)}
    }
    writeFileSync(join(stage,'vendor','SHA256SUMS'),[...archives].sort().map(f=>sums.get(f)+'  '+f).join('\n')+'\n')
    for(const path of ['LICENSE-APACHE-2.0.txt','LICENSE-stalegreen-MIT.txt','LICENSE-nodable-entities-MIT.txt','THIRD_PARTY_NOTICES.md','UPSTREAM.md'])cpSync(join(root,'vendor',path),join(stage,'vendor',path))
    // Retain the original upstream archive for provenance, not installation.
    cpSync(join(root,'vendor','dsh-verification-1.0.0.tgz'),join(stage,'vendor','dsh-verification-1.0.0.tgz'))
    const entry=target==='core'?'./src/core/index.js':'./src/adapters/opencode/plugin.mjs'
    writeFileSync(join(stage,'package.json'),JSON.stringify({name,version:manifest.version,private:true,type:'module',main:entry,exports:target==='core'?{'.':entry,'./dotnet':'./src/dotnet.js'}:{'.':entry,'./core':'./src/core/index.js','./tui':'./src/adapters/opencode/tui.tsx','./gui-experimental':'./dist/gui-experimental.cjs'},engines:manifest.engines,dependencies:reduced.packages[''].dependencies},null,2)+'\n')
    writeFileSync(join(stage,'package-lock.json'),JSON.stringify(reduced,null,2)+'\n')
    writeFileSync(join(stage,'.npmrc'),'offline=true\nlegacy-peer-deps=true\nignore-scripts=true\naudit=false\nfund=false\n')
    const cache=join(stage,'.npm-cache')
    execFileSync(process.execPath,[process.env.npm_execpath,'ci','--offline','--ignore-scripts','--legacy-peer-deps','--no-audit','--no-fund','--cache',cache],{cwd:stage,stdio:'inherit'})
    rmSync(cache,{recursive:true,force:true})
    assert(!existsSync(join(stage,'node_modules','@deepseek-ai'))&&!existsSync(join(stage,'node_modules','@opencode')),'Unexpected host SDK installed')
    const smoke="import assert from 'node:assert/strict'; const p=await import(process.argv[1]); assert.equal(typeof "+(target==='core'?"p.mountEngineeringCore":"p.default.setup")+",'function'); for(const n of "+JSON.stringify(common)+") await import(n); await import('./src/core/portable-verification.mjs')"
    execFileSync(process.execPath,['--input-type=module','-e',smoke,entry],{cwd:stage,stdio:'inherit'})
    if(target==='opencode')cpSync(join(root,'INSTALL-OPENCODE.md'),join(stage,'INSTALL-OPENCODE.md'))
    writeFileSync(join(stage,'BUILD.json'),JSON.stringify({commit:git('rev-parse','HEAD'),version:manifest.version,target,offlineInstall:'passed',smoke:'passed'},null,2)+'\n')
    renameSync(stage,final);published=true
    console.log('Built '+final)
  }finally{if(!published)rmSync(stage,{recursive:true,force:true})}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main()
