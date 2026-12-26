// Native bridge: existing DSH MCP tools only, never launch or activate servers.
// Provider observations are navigation hints, not compiler evidence.
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep, extname } from 'node:path';
import { lstatSync, realpathSync, readFileSync, readdirSync } from 'node:fs';
import { invoke } from './backend.js';

const LIMIT=512*1024;
const providers={
  roslyn:['search_symbols','find_references','find_implementations'],
  serena:['get_current_config','list_queryable_projects','initial_instructions','find_symbol','find_referencing_symbols','find_implementations']
};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const short=v=>typeof v==='string'&&v.length>0&&v.length<=512&&!/[\x00-\x1f]/.test(v);
const equal=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;

export function semanticCatalog(ctx,agent) {
  const names=new Set(ctx.tools.getAll(agent).map(t=>t.name));
  return Object.fromEntries(Object.entries(providers).map(([provider,tools])=>[provider,
    tools.filter(t=>names.has('mcp__'+provider+'__'+t))]));
}

function readValue(result) {
  if(!result||result.isError) throw Error('provider-call-failed');
  let value=result.value;
  if(object(value)&&value.isError)throw Error('provider-call-failed');
  if(object(value)&&object(value.structuredContent))value=value.structuredContent;
  else if(Array.isArray(value?.content)||value===undefined){
    const blocks=value?.content??result.content;
    if(!Array.isArray(blocks)||blocks.length!==1||blocks[0].type!=='text')throw Error('provider-response-unsupported');
    value=blocks[0].text;
  }
  if(Buffer.byteLength(typeof value==='string'?value:JSON.stringify(value)??'')>LIMIT)throw Error('provider-response-too-large');
  if(typeof value==='string'){try{return JSON.parse(value);}catch{return value;}}
  return value;
}

function sameRoot(path,root) {
  try{return short(path)&&isAbsolute(path)&&equal(realpathSync.native(path),root);}catch{return false;}
}
function serenaRoot(config,root) {
  // Known structured paths and explicit textual root fields; never infer the
  // active checkout from a project name or a list of available projects.
  if(object(config)){
    const active=config.active_project??config.activeProject;
    const path=active?.root??active?.path??active?.project_root??config.active_project_root??config.project_root;
    return path===undefined?null:sameRoot(path,root);
  }
  if(typeof config!=='string')return null;
  const paths=[...config.matchAll(/^(?:Active project root|Project root|Active project path):\s*(.+)$/gim)].map(m=>m[1].trim());
  const active=config.match(/^Active project:\s*(.+)$/im)?.[1]?.trim();
  if(active&&isAbsolute(active))paths.push(active);
  const embedded=active?.match(/\((?:path:\s*)?([^()]+)\)$/i)?.[1];
  if(embedded&&isAbsolute(embedded))paths.push(embedded);
  return paths.length?paths.every(p=>sameRoot(p,root)):null;
}
function solutionPath(root,requested) {
  function checked(raw){
    if(!short(raw)||raw.replaceAll('\\','/').split('/').includes('..'))return;
    try{
      const path=resolve(root,raw),rel=relative(root,path);
      if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||!['.sln','.slnx'].includes(extname(path).toLowerCase())||
          !equal(realpathSync.native(path),path)||!lstatSync(path).isFile()||lstatSync(path).nlink!==1)return;
      return path;
    }catch{return;}
  }
  if(requested)return checked(requested);
  // Prefer an unambiguous root-level solution. If absent, look in bounded
  // source directories. Never select arbitrarily among multiple solutions.
  const candidates=[], queue=[[root,0]];
  let visited=0;
  while(queue.length&&visited++<256){
    const [dir,depth]=queue.shift();
    let entries;try{entries=readdirSync(dir,{withFileTypes:true});}catch{return;}
    if(entries.length>4096)return;
    for(const entry of entries){
      if(entry.isFile()&&['.sln','.slnx'].includes(extname(entry.name).toLowerCase())){
        const path=checked(join(dir,entry.name));if(path)candidates.push(path);
      }
      if(depth<4&&entry.isDirectory()&&!entry.name.startsWith('.')&&!['bin','obj','node_modules','packages'].includes(entry.name.toLowerCase()))
        queue.push([join(dir,entry.name),depth+1]);
    }
    if(dir===root&&candidates.length)return candidates.length===1?candidates[0]:undefined;
    if(candidates.length>1)return;
  }
  return !queue.length&&candidates.length===1?candidates[0]:undefined;
}
function fileProof(root,raw,allowRelative) {
  if(!short(raw)||(!allowRelative&&!isAbsolute(raw)))return;
  try{
    const segments=raw.replaceAll('\\','/').split('/');
    if(segments.includes('..')||segments.includes('.'))return;
    const path=resolve(root,raw),rel=relative(root,path);
    if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||extname(path).toLowerCase()!=='.cs'||
        rel.split(sep).some(p=>p.startsWith('.')||['bin','obj'].includes(p.toLowerCase())))return;
    const info=lstatSync(path),actual=realpathSync.native(path);
    if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>2*1024*1024||!equal(actual,path))return;
    const rawBytes=readFileSync(path);
    if(rawBytes.length>2*1024*1024)return;
    return {path:rel.split(sep).join('/'),line_count:rawBytes.toString('utf8').split(/\r\n|\n|\r/).length,
      content_hash:'sha256:'+createHash('sha256').update(rawBytes).digest('hex')};
  }catch{return;}
}
function rows(value,keys) {
  if(Array.isArray(value))return value;
  if(!object(value)||value.success===false||value.error||value.isError)return [];
  for(const k of keys)if(Array.isArray(value[k]))return value[k];
  if(object(value.data))return rows(value.data,keys);
  return [];
}
function serenaRows(value,kind){
  if(Array.isArray(value))return value;
  if(!object(value))return [];
  const direct=rows(value,['symbols','references','implementations','results','matches']);
  if(direct.length||kind!=='reference')return direct;
  // Recent Serena groups references by relative_path and symbol kind.
  const result=[];
  for(const [path,groups] of Object.entries(value).slice(0,100)){
    if(!object(groups)||extname(path).toLowerCase()!=='.cs')continue;
    for(const group of Object.values(groups).slice(0,20))
      if(Array.isArray(group))for(const row of group.slice(0,100))
        if(object(row)&&result.length<100)result.push({...row,relative_path:path});
  }
  return result;
}
function location(root,provider,row,rootBound,kind,anchor) {
  if(!object(row))return;
  const loc=row.location??row;
  if(!object(loc))return;
  const raw=provider==='serena'?(row.relative_path??loc.relative_path??row.file_path):
    (loc.file??loc.filePath??loc.sourceFile??loc.file_path??loc.path??row.file??row.filePath??row.sourceFile);
  const proof=fileProof(root,raw,rootBound);
  if(!proof)return;
  const name=provider==='serena'?(row.name_path??row.name):(row.fullyQualifiedName??row.fullName??row.name??row.symbolName??row.displayName);
  const line=provider==='serena'?(row.body_location?.start_line??loc.body_location?.start_line):
    (loc.line??loc.lineNumber??loc.startLine??row.line);
  const oneBased=provider==='serena'&&Number.isInteger(line)?line+1:line;
  if(!Number.isInteger(oneBased)||oneBased<1||oneBased>proof.line_count)return;
  if(kind!=='reference'&&!short(name))return;
  if(kind==='reference'&&row.isDefinition===true)return;
  const {line_count,...evidence}=proof;
  const column=provider==='roslyn'?(loc.column??row.column):undefined;
  return {kind,name:short(name)?name:anchor.name,...evidence,line:oneBased,
    ...(Number.isInteger(column)&&column>0&&column<=100000?{column}:{}),
    location_role:kind==='reference'&&provider==='roslyn'?'reference-site':kind==='reference'?'referencing-symbol':'declaration',
    ...(anchor?{anchor:{name:anchor.name,path:anchor.path,line:anchor.line,content_hash:anchor.content_hash,...(anchor.column?{column:anchor.column}:{})}}:{})};
}
const leaf=name=>name.split(/[./]/).at(-1);
function matches(row,query) {
  const name=row.name;
  return name===query||name.replace(/^global::/,'')===query||name.replaceAll('/','.')===query||
    (!/[./]/.test(query)&&leaf(name).replace(/\[\d+\]$/,'')===query);
}

export async function providerNavigation(ctx,options,agent,root,args,signal,isCurrent,primary,toolStep) {
  const catalog=semanticCatalog(ctx,agent), hints=[], diagnostics={};
  if(!options.semanticMcp||(!catalog.roslyn.length&&!catalog.serena.length))return primary;
  if(primary.result==='semantic-byte-budget'||primary.ok!==true||Buffer.byteLength(JSON.stringify(primary))>=(args.max_bytes??16000)-512)return primary;
  if(primary.result==='matches'&&!primary.partial&&!args.compare_providers)return primary;
  const maxItems=Math.min(args.max_items??20,20),limit=args.max_bytes??16000;
  if(typeof args.query!=='string'||args.query.length>512||limit<1024||args.source_path&&(isAbsolute(args.source_path)||!fileProof(root,args.source_path,true)))return primary;
  // An explicit compilation scope is never silently emulated by a live MCP.
  if(args.project||args.configuration&&args.configuration!=='Debug'||args.target&&args.target!=='net10.0')return primary;
  const budget=AbortSignal.timeout(options.semanticMcpTimeoutMs);
  const callSignal=AbortSignal.any([signal,budget]);
  function current(){signal.throwIfAborted();if(!isCurrent())throw Error('Knowledge: project changed during provider read');}
  async function call(provider,tool,required,optional={}){
    current();callSignal.throwIfAborted();
    if(!providers[provider].includes(tool))throw Error('provider-tool-unsupported');
    const name='mcp__'+provider+'__'+tool;
    const def=ctx.tools.getAll(agent).find(t=>t.name===name);
    const schema=def?.parameters;
    if(!schema||!object(schema.properties)||Object.keys(required).some(k=>!Object.hasOwn(schema.properties,k)))
      throw Error('provider-tool-schema-unsupported');
    const input={...required,...Object.fromEntries(Object.entries(optional).filter(([k])=>Object.hasOwn(schema.properties,k)&&optional[k]!==undefined))};
    if((schema.required??[]).some(k=>!Object.hasOwn(input,k)))throw Error('provider-tool-schema-unsupported');
    const output=await ctx.tools.execute({agent,toolStep,signal:callSignal,calls:[{type:'tool-call',id:'knowledge-semantic-'+randomUUID(),name,arguments:JSON.stringify(input)}]});
    current();callSignal.throwIfAborted();
    return readValue(output.results[0]?.result);
  }
  async function serenaBound(){
    if(!catalog.serena.includes('get_current_config'))return null;
    const config=await call('serena','get_current_config',{});
    const direct=serenaRoot(config,root);
    if(direct!==null)return direct;
    const active=typeof config==='string'?config.match(/^Active project:\s*(.+)$/im)?.[1]?.trim():undefined;
    if(!short(active))return null;
    // Current Serena exposes only the active NAME in get_current_config.
    // Resolve that name using its registered-project map, or its documented
    // per-session activation message. Do not execute or forward instructions.
    if(catalog.serena.includes('list_queryable_projects')){
      const projects=await call('serena','list_queryable_projects',{}, {symbol_access:false});
      if(object(projects)&&Object.hasOwn(projects,active))return sameRoot(projects[active],root);
    }
    if(catalog.serena.includes('initial_instructions')){
      const instructions=await call('serena','initial_instructions',{});
      if(typeof instructions==='string'){
        const message=instructions.match(/(?:The project with name |Created and activated a new project with name )'([^'\r\n]+)' at ([^\r\n]+?)(?: is activated\.|\.)(?:\r?\n|$)/);
        if(message&&message[1]===active)return sameRoot(message[2],root);
      }
    }
    return null;
  }
  function collect(provider,found,rootBound,kind,anchor){
    const added=[];
    for(const row of found.slice(0,100)){
      if(hints.length>=maxItems)break;
      const item=location(root,provider,row,rootBound,kind,anchor);
      if(!item||kind==='symbol'&&(!matches(item,args.query)||args.source_path&&item.path!==args.source_path.replaceAll('\\','/')))continue;
      if(hints.some(h=>h.provider===provider&&h.kind===kind&&h.name===item.name&&h.path===item.path&&h.line===item.line&&h.column===item.column))continue;
      const hint={provider,...item};hints.push(hint);added.push(hint);
    }
    return added;
  }
  // Prefer Roslyn for C#, fall back to Serena if no validated Roslyn symbols.
  for(const provider of ['roslyn','serena']){
    if(!catalog[provider].length||hints.length||budget.aborted)continue;
    try{
      let found,rootBound=false,solution;
      if(provider==='roslyn'){
        const def=ctx.tools.getAll(agent).find(t=>t.name==='mcp__roslyn__search_symbols');
        if(Object.hasOwn(def?.parameters?.properties??{},'solutionPath')){
          solution=solutionPath(root,args.solution);
          if(!solution)throw Error('provider-solution-unavailable-or-ambiguous');
        }else if(args.solution)throw Error('provider-solution-scope-unsupported');
        const query=leaf(args.query.replace(/^global::/,''));
        found=rows(await call(provider,'search_symbols',{query},{maxResults:maxItems,solutionPath:solution,
          exactMatch:true,caseSensitive:true,...(args.source_path?{sourceFile:join(root,args.source_path)}:{})}),['symbols','results','matches']);
      }else{
        if(args.solution)throw Error('provider-solution-scope-unsupported');
        let binding=null;
        try{binding=await serenaBound();}catch{current();}
        if(binding===false){diagnostics[provider]='wrong-active-project';continue;}
        rootBound=binding===true;
        const optional={include_body:false,depth:0,substring_matching:false,max_answer_chars:20000};
        if(args.source_path){if(!fileProof(root,args.source_path,true))throw Error('provider-source-path-invalid');optional.relative_path=args.source_path;}
        found=serenaRows(await call(provider,'find_symbol',{name_path_pattern:args.query.includes('/')?args.query:leaf(args.query)},{...optional,max_matches:maxItems}),'symbol');
        // Recheck the active workspace after the relative result, not just before it.
        if(rootBound&&await serenaBound()!==true)throw Error('provider-project-changed');
      }
      const selected=collect(provider,found,rootBound,'symbol');
      diagnostics[provider]=selected.length?'observed':rootBound?'no-validated-matches':'no-absolute-or-root-bound-matches';
      if(selected.length===1&&(args.depth??2)>0&&(args.direction??'both')!=='outgoing'&&hints.length<maxItems){
        const anchor=selected[0];
        try {
          let refs;
          if(provider==='roslyn'&&catalog.roslyn.includes('find_references')){
            refs=rows(await call(provider,'find_references',{sourceFile:join(root,anchor.path),symbolName:leaf(anchor.name)},
              {solutionPath:solution,line:anchor.line,column:anchor.column,maxResults:maxItems-hints.length,includeDeclaration:false}),['references','locations','results']);
          }else if(provider==='serena'&&rootBound&&catalog.serena.includes('find_referencing_symbols')){
            refs=serenaRows(await call(provider,'find_referencing_symbols',{name_path:anchor.name,relative_path:anchor.path},
              {include_body:false,max_answer_chars:20000}),'reference');
            if(await serenaBound()!==true)throw Error('provider-project-changed');
          }
          if(refs)collect(provider,refs,rootBound,'reference',anchor);
          if(hints.length<maxItems&&catalog[provider].includes('find_implementations')){
            let implementations;
            if(provider==='roslyn'){
              implementations=rows(await call(provider,'find_implementations',{sourceFile:join(root,anchor.path),symbolName:leaf(anchor.name)},
                {solutionPath:solution,line:anchor.line,column:anchor.column,maxResults:maxItems-hints.length}),['implementations','results']);
            }else if(rootBound){
              implementations=serenaRows(await call(provider,'find_implementations',{name_path:anchor.name,relative_path:anchor.path},
                {include_info:false,max_answer_chars:20000}),'implementation');
              if(await serenaBound()!==true)throw Error('provider-project-changed');
            }
            if(implementations)collect(provider,implementations,rootBound,'implementation',anchor);
          }
        }catch{current();diagnostics[provider]='partial-reference-coverage';}
      }
    }catch(error){current();diagnostics[provider]=budget.aborted?'timeout':
      ['provider-solution-unavailable-or-ambiguous','provider-solution-scope-unsupported','provider-tool-schema-unsupported',
       'provider-project-changed','provider-response-unsupported','provider-response-too-large','provider-call-failed'].includes(error?.message)
        ?error.message:'unavailable-or-incompatible';}
  }
  current();
  const navigation={authority:'live-mcp-navigation-only',partial:true,provider_revision_verified:false,
    configuration_verified:false,absence_not_proven:true,providers:diagnostics,hints:[]};
  const output={...primary,provider_navigation:navigation};
  for(const hint of hints){
    navigation.hints.push(hint);
    if(Buffer.byteLength(JSON.stringify(output))>limit-400){navigation.hints.pop();break;}
  }
  if(args.compare_providers){
    const matching=navigation.hints.filter(h=>h.kind==='symbol'||h.kind==='implementation');
    navigation.comparison={authority:'source-location-agreement-only',matched:matching.filter(h=>(primary.symbols??[]).some(n=>leaf(h.name)===n.name&&n.evidence.some(p=>p.path===h.path&&p.line===h.line&&p.content_hash===h.content_hash))).length,compared:matching.length,
      absence_not_proven:true,compiler_equivalence_verified:false};
  }
  if(navigation.hints.length){
    // The backend revalidates source bytes and stores only an advisory graph.
    // No provider output is allowed into the canonical claims/edges.
    try{
      const saved=await invoke(ctx.subprocess,{...options,timeoutMs:Math.min(options.readTimeoutMs,5000)},root,
        'semantic-navigation',{query:args.query,hints:navigation.hints},signal);
      current();
      navigation.capture=saved.capture;
      if(!saved.capture)navigation.hints=[];
    }catch{current();navigation.hints=[];navigation.capture='not-saved-or-source-changed';}
    if(navigation.hints.length&&primary.result!=='matches')output.result='navigation-hints';
  }
  return Buffer.byteLength(JSON.stringify(output))<=limit?output:primary;
}
