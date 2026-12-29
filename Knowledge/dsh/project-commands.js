import { randomUUID } from 'node:crypto';
import { workspace, invoke, invokeMaintenance } from './backend.js';

// Commands use the same project serialization and workspace lifetime as tools.
// Keeping registration here makes the root plugin a lifecycle entry point.
export function registerProjectCommands(ctx, { options, lifetime, active, status, rootOf, localRoot,
  signalFor, serialized, invalidateRoot, maintenanceStatus, collect, confluenceState, learningStatus, learningRetry }) {
  ctx.commands.register({name:'knowledge-learning-retry',description:'Requeue retained failed background learning tasks',
    handler:async({agent,rawInput})=>{
      if(rawInput?.trim())return {kind:'error',text:'Knowledge: this command takes no arguments.'};
      const root=localRoot(agent);if(!root)return {kind:'error',text:'Knowledge: local workspace required.'};
      try{return {kind:'success',text:JSON.stringify({requeued:learningRetry?.(root)??0})};}
      catch{return {kind:'error',text:'Knowledge: learning queue unavailable.'};}
    }
  });
  for (const [name, command, description] of [
    ['knowledge-init','manual-init','Create the project Knowledge database, discover primary source and import validated candidates'],
    ['knowledge-update','manual-update','Refresh Knowledge, import validated candidates and compact if needed (--force-repack to always compact)']
  ]) {
    ctx.commands.register({
      name, description,
      handler: async ({agent, rawInput, signal}) => {
        const raw=rawInput?.trim(), forceRepack=command==='manual-update' && raw==='--force-repack';
        if (raw && !forceRepack) return {kind:'error',text:command==='manual-update'?'Knowledge: use /knowledge-update [--force-repack].':'Knowledge: this command takes no arguments.'};
        let root;
        try { root = workspace(ctx,agent,false); }
        catch { return {kind:'error',text:'Knowledge: invalid local workspace.'}; }
        if (!root) return {kind:'error',text:'Knowledge: a local project workspace is required.'};
        const operationSignal = signalFor(agent.session,signal);
        try {
          const result = await serialized(root,operationSignal,() => {
            if (workspace(ctx,agent,false) !== root) throw Error('Knowledge: workspace changed before start.');
            return invokeMaintenance(ctx.subprocess,options,root,command,operationSignal,undefined,forceRepack);
          });
          // Never display a result from a previous workspace.
          if (workspace(ctx,agent,false) !== root) return {kind:'error',text:'Knowledge: workspace changed; inspect the original project for the operation result.'};
          const state = active.get(rootOf(agent)?.session);
          if (state?.root === root) {
            state.context = undefined;state.contextJob = undefined;state.agentContexts=new WeakMap();state.discovery = undefined;
          }
          invalidateRoot(root);
          const error = result.import?.state === 'BLOCKED' || result.discovery?.reason === 'primary-branch-unavailable' || result.storage?.ok === false;
          return {kind:error?'error':'success',text:JSON.stringify(result,null,2)};
        } catch (error) {
          return {kind:'error',text:operationSignal.aborted?'Knowledge: cancelled.':
            error instanceof Error?error.message:'Knowledge operation failed.'};
        }
      }
    });
  }
  ctx.commands.register({
    name:'knowledge-semantic-index',description:'Build the optional Roslyn index of the primary or committed working solution',
    input:{hint:'Solution path, or JSON {solution,configuration,target,scope,evaluated}; empty uses the sole solution'},
    handler:async({agent,rawInput,signal=lifetime.signal})=>{
      const root=localRoot(agent);
      if(!root)return {kind:'error',text:'Knowledge: initialize the current project first.'};
      if(!options.semanticAnalyzer)return {kind:'error',text:'Knowledge: configure the trusted semanticAnalyzer DLL. Lexical context remains available.'};
      let request={};
      const raw=(rawInput??'').trim();
      try{
        if(raw.length>8192)throw Error('Semantic input too large');
        request=raw.startsWith('{')?JSON.parse(raw):raw?{solution:raw}:{};
        if(!request||typeof request!=='object'||Array.isArray(request)||Object.keys(request).some(k=>!['solution','configuration','target','scope','evaluated'].includes(k)))
          throw Error('Only solution, configuration, target, scope and evaluated may be supplied');
        const operationSignal=signalFor(agent.session,signal);
        const result=await serialized(root,operationSignal,()=>{
          if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
          return invoke(ctx.subprocess,{...options,timeoutMs:options.maintenanceTimeoutMs},root,'semantic-index',
            {...request,analyzer:options.semanticAnalyzer,timeout:Math.max(1,Math.floor(options.maintenanceTimeoutMs/1000)-3)},operationSignal);
        });
        if(localRoot(agent)!==root)return {kind:'error',text:'Knowledge: workspace changed; inspect the original project.'};
        return {kind:result.state==='SKIPPED'?'error':'success',text:JSON.stringify(result,null,2)};
      }catch(error){return {kind:'error',text:error instanceof Error?error.message:'Knowledge semantic indexing failed'};}
    }
  });
  for(const [name,action,description] of [
    ['knowledge-decision','decision','Record or revise an explicitly confirmed architecture decision'],
    ['knowledge-trace-link','trace','Record or revise an explicitly reviewed requirement trace link'],
    ['knowledge-term','term','Record or revise explicitly reviewed project-local terminology'],
    ['knowledge-runtime-record','runtime','Record immutable operator-reported monitoring aggregates'],
    ['knowledge-test-results','run','Import a scoped NUnit3 XML execution artifact']]){
    ctx.commands.register({name,description,input:{hint:action==='run'?'JSON {path,revision,solution,configuration,target}':'JSON {id,expected_revision,data}'},
      handler:async({agent,rawInput,signal=lifetime.signal})=>{
        const root=localRoot(agent);
        if(!root)return {kind:'error',text:'Knowledge: initialize the current project first.'};
        try{
          const raw=(rawInput??'').trim();if(raw.length>64000)throw Error('Knowledge input too large');
          const request=JSON.parse(raw);
          if(!request||typeof request!=='object'||Array.isArray(request))throw Error('Expected JSON object');
          const fields=action==='run'?['path','revision','solution','configuration','target']:['id','expected_revision','data'];
          if(Object.keys(request).length!==fields.length||fields.some(k=>!Object.hasOwn(request,k)))throw Error('Unexpected or missing input fields');
          const operationSignal=signalFor(agent.session,signal);
          const result=await serialized(root,operationSignal,()=>{
            if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
            return invoke(ctx.subprocess,{...options,timeoutMs:options.maintenanceTimeoutMs},root,
              action==='run'?'test-results':'engineering-manage',action==='run'?request:{...request,action},operationSignal);
          });
          if(localRoot(agent)!==root)return {kind:'error',text:'Knowledge: workspace changed; inspect the original project.'};
          return {kind:'success',text:JSON.stringify(result,null,2)};
        }catch(error){return {kind:'error',text:error instanceof Error?error.message:'Knowledge engineering operation failed'};}
      }});
  }
  ctx.commands.register({name:'knowledge-engineering-archive',description:'Archive immutable engineering history without losing references',
    input:{hint:'Optional JSON {observations_before:"YYYY-MM-DD"}; empty archives superseded revisions only'},
    handler:async({agent,rawInput,signal=lifetime.signal})=>{
      const root=localRoot(agent);
      if(!root)return {kind:'error',text:'Knowledge: initialize the current project first.'};
      try{
        const raw=(rawInput??'').trim();if(raw.length>4096)throw Error('Knowledge input too large');
        const request=raw?JSON.parse(raw):{};
        const operationSignal=signalFor(agent.session,signal);
        const result=await serialized(root,operationSignal,()=>{
          if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
          return invoke(ctx.subprocess,{...options,timeoutMs:options.maintenanceTimeoutMs},root,'engineering-archive',request,operationSignal);
        });
        if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
        return {kind:'success',text:JSON.stringify(result,null,2)};
      }catch(error){return {kind:'error',text:error instanceof Error?error.message:'Knowledge engineering archive failed'};}
    }});
  ctx.commands.register({
    name:'knowledge-runtime-import',description:'Import a normalized monitoring JSON artifact and hash exact bytes',
    input:{hint:'JSON {path}'},
    handler:async({agent,rawInput,signal=lifetime.signal})=>{
      const root=localRoot(agent);
      if(!root)return {kind:'error',text:'Knowledge: initialize the current project first.'};
      try{
        const raw=(rawInput??'').trim();if(raw.length>4096)throw Error('Knowledge input too large');
        const request=JSON.parse(raw);
        if(!request||typeof request.path!=='string'||Object.keys(request).length!==1)throw Error('Expected JSON {path}');
        const operationSignal=signalFor(agent.session,signal);
        const result=await serialized(root,operationSignal,()=>{
          if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
          return invoke(ctx.subprocess,{...options,timeoutMs:options.maintenanceTimeoutMs},root,'runtime-import',request,operationSignal);
        });
        if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
        return {kind:'success',text:JSON.stringify(result,null,2)};
      }catch(error){return {kind:'error',text:error instanceof Error?error.message:'Knowledge runtime import failed'};}
    }});
  for (const [name,command,description] of [
    ['knowledge-overlay','overlay','Inspect temporary feature and uncommitted changes'],
    ['knowledge-architecture','architecture','Inspect static architecture map'],
    ['knowledge-gaps','gaps','Inspect known evidence and coverage gaps'],
    ['knowledge-evaluate','evaluate','Evaluate reviewed retrieval and paired task corpus']]) {
    ctx.commands.register({name,description,input:{hint:command==='evaluate'?'JSON {cases,repeats,paired_runs,experiment_runs}':command==='gaps'?'Optional next_cursor or details_cursor from this command; use readonly tool for filters':'No arguments; use readonly tool for filtered queries'},
      handler:async({agent,rawInput,signal=lifetime.signal})=>{
        const root=localRoot(agent);
        if(!root)return {kind:'error',text:'Knowledge: initialize the current project first.'};
        try{
          const raw=(rawInput??'').trim();
          if(Buffer.byteLength(raw,'utf8')>(command==='evaluate'?1024*1024:64000))throw Error('Knowledge input too large');
          if(command!=='evaluate'&&command!=='gaps'&&raw)throw Error('This command takes no arguments; use the corresponding readonly tool for filters.');
          if(command==='gaps'&&raw&&!/^g1\.\d{1,10}\.\d{1,10}\.[a-f0-9]{64}$/.test(raw))throw Error('Invalid gaps cursor');
          const value=command==='evaluate'?JSON.parse(raw):undefined;
          const operationSignal=signalFor(agent.session,signal);
          const result=await invoke(ctx.subprocess,{...options,timeoutMs:options.maintenanceTimeoutMs},root,command,value,operationSignal,command==='gaps'&&raw?['--cursor',raw]:[]);
          if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed during read');
          return {kind:'success',text:JSON.stringify(result,null,2)};
        }catch(error){return {kind:'error',text:error instanceof Error?error.message:'Knowledge operation failed'};}
      }});
  }
  ctx.commands.register({
    name: 'knowledge-confluence', description: 'Study Confluence pages or resume saved snapshots without fetching',
    input: {hint:'Confluence page URLs or IDs (empty: resume saved snapshots)'},
    handler: async ({agent,rawInput,signal = lifetime.signal}) => {
      const root=localRoot(agent);
      if (!root) return {kind:'error',text:'Knowledge: initialize the current local project first.'};
      const input=(rawInput ?? '').trim();
      if (input.length > 8000 || signal.aborted) return {kind:'error',text:'Invalid Confluence study request or cancelled.'};
      if (!input) {
        const state={root,agent,report:{},...confluenceState()};
        status.set(agent.session,{root,report:state.report});
        const result=await collect(state,signalFor(agent.session,signal));
        if (localRoot(agent)!==root) return {kind:'error',text:'Knowledge: workspace changed; inspect the original project.'};
        return {kind:result?'success':'error',text:JSON.stringify(state.report,null,2)};
      }
      agent.followup({id:randomUUID(),role:'user',source:{kind:'user'},
        content:[{type:'text',text:'/knowledge-confluence '+input}]});
      return {kind:'success',text:'Confluence study queued; check /knowledge-status after the turn. Candidates require /knowledge-update.'};
    }
  });
  ctx.commands.register({
    name: 'knowledge-status', description: 'Show database size, knowledge, pending candidates, primary snapshot and latest session phases',
    handler: async ({agent,rawInput,signal = lifetime.signal}) => {
      if (rawInput?.trim()) return {kind:'error',text:'Knowledge: this command takes no arguments.'};
      let root;
      try { root = workspace(ctx,agent,false); }
      catch { return {kind:'error',text:'Knowledge: invalid local workspace.'}; }
      if (!root) return {kind:'error',text:'Knowledge: a local project workspace is required.'};
      const owner = status.get(rootOf(agent)?.session);
      const own = status.get(agent.session);
      const report = (owner?.root === root ? owner : own?.root === root ? own : undefined)?.report;
      const phases = () => Object.fromEntries(Object.entries(report ?? {}).map(([phase,{startedAt,...row}]) =>
        [phase,startedAt === undefined ? row : {...row,elapsedMs:Math.round(performance.now()-startedAt)}]));
      const operationSignal = signalFor(agent.session,signal);
      const sameWorkspace = () => {
        try { return workspace(ctx,agent,false) === root; }
        catch { return false; }
      };
      try {
        // No writer queue, validation, Discovery, or model calls. The backend
        // uses a read-only telemetry transaction and may report maintenance-busy.
        const result = await invoke(ctx.subprocess,options,root,'status-summary',undefined,operationSignal);
        if (!sameWorkspace()) return {kind:'error',text:'Knowledge: workspace changed; retry status.'};
        return {kind:'success',text:JSON.stringify({...result,background_learning:learningStatus?.(root),background_maintenance:maintenanceStatus?.(root),phases:phases()},null,2)};
      } catch (error) {
        if (!sameWorkspace())
          return {kind:'error',text:'Knowledge: workspace changed; retry status.'};
        return {kind:'error',text:JSON.stringify({ok:false,project:root,
          error:operationSignal.aborted?'Knowledge: cancelled.':error instanceof Error?error.message:'Knowledge status failed.',
          background_maintenance:maintenanceStatus?.(root),phases:phases()},null,2)};
      }
    }
  });
}
