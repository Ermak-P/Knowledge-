import { createHash } from 'node:crypto';

// Prompt assembly is synchronous and never performs Git, SQLite or network IO.
export function registerContextPrompt(ctx, { options, active, rootOf, localRoot }) {
  // Instruct the model to request Knowledge only when project facts/rules
  // matter. The advisory snapshot is delivered after an actual data read;
  // assembling the first prompt never invokes Python or Git.
  ctx.systemPrompt.context({
    name: 'knowledge-project-context', order: 800, interpolate: false, required: true,
    text: ({agent}) => {
      if (!agent || !localRoot(agent)) return '';
      let guidance = 'For Confluence page study, read actual pages using the configured Confluence MCP. When semantic learning is enabled, recognized full page results with native IDs, versions and bodies are collected automatically at turn end. For /knowledge-confluence with URLs or IDs, fetch only the requested pages; previously registered snapshots awaiting analysis are resumed automatically. If automatic capture is disabled or cannot recognize a page, use mcp__knowledge__knowledge_confluence to register exact full snapshots and analyze using returned snapshot coverage chunks; fetch real missing metadata if possible. Never fabricate metadata, page content or coverage. Collection only queues candidates; /knowledge-update imports validated candidates. Report missing MCP capabilities or incomplete results. For project-specific engineering work, call mcp__knowledge__knowledge_context before relying on project knowledge, planning or changing code. Greetings and general questions do not require Knowledge. Search once with specific domain terms or identifiers; only refine once for the same missing fact. Do not repeat broad paraphrased searches or mistake lexical declarations for a compiled symbol or business definition; conditional compilation is not evaluated on the lexical path. If Knowledge lacks confirmed evidence, inspect filtered diagnostics and documented excerpts. A document search summary is inferred; its quote establishes only registered document text. State the limit instead of looping. Honor requests to use only Knowledge. ';
      if(options.semanticAnalyzer||options.semanticMcp&&ctx.tools.getAll(agent).some(t=>['mcp__roslyn__search_symbols','mcp__serena__find_symbol'].includes(t.name))) guidance += 'For C# symbols, DI or callers, use mcp__knowledge__knowledge_symbols with the exact symbol name or signature and optional source path. Verified primary compiler evidence is separate from live MCP navigation hints (worktree, unknown compilation scope). Unavailable or partial results fall back to lexical context and permitted source navigation. A reference is not necessarily a call or runtime behavior. ';
      if (options.autoUpdateOnStale) guidance += 'On an engineering context read Knowledge may schedule a remote primary check in the background at a bounded interval. A failed remote check leaves the last verified local snapshot usable with a freshness warning. If Knowledge detects a stale verified primary snapshot or pending publication of verified scan candidates, the plugin schedules refresh or import of only that scan. A progress receipt identifies the operation; keep working with allowed source code, without polling or waiting. Completed context may arrive at a later step if the same task is still active. A context deadline returns a partial response, not proof of missing facts. Conflicts and human decisions require explicit review. If publication remains unresolved, report the limitation and continue according to the user task; do not retry maintenance in the same turn. ';
      const state = active.get(rootOf(agent)?.session);
      if (state && localRoot(agent) === state.root && state.confluenceGaps)
        guidance += 'Knowledge detected Confluence collection gaps in this turn. Do not treat a partial read as complete or choose between conflicting bodies for the same version. Re-read consistently to resolve conflicts; register only complete, unambiguous snapshots with their actual source metadata and bytes. ';
      guidance += 'For change impact use mcp__knowledge__knowledge_impact; for NUnit static dependencies and imported execution observations use knowledge_tests. For versioned requirement links and explicit architecture decisions use knowledge_traceability and knowledge_decisions. Missing links or static dependencies never prove runtime coverage. ';
      guidance += 'For feature/staged/uncommitted changes use knowledge_overlay; primary claims are not feature facts. For project vocabulary use knowledge_dictionary and optionally use_dictionary=true on knowledge_context; ambiguous or stale aliases are not authoritative. Opt into fingerprints with known={}; pass known fingerprints only when the exact prior records and evidence remain visible after compaction. Use knowledge_architecture for static maps, knowledge_runtime for window-scoped monitoring observations, and knowledge_gaps to identify reviewed coverage gaps; follow next_cursor for unchecked claims and details_cursor for omitted findings. Rules diagnostics identify omitted decisions or potential overlaps; inspect knowledge_decisions when needed and honor newer applicable user instructions. ';
      if (!options.semanticLearning) guidance += 'Automatic semantic learning is disabled. ';
      if(options.evaluationProfile!=='manual')guidance = 'For project engineering, use mcp__knowledge__knowledge_context before relying on project facts. Greetings require no Knowledge. Search specific terms, refine once, preserve freshness limits, never infer facts from missing evidence. Use available read tools only. '+(options.evaluationProfile==='delta-graph'?'Use verified graph and dictionary only when relevant. ':'')+'Controlled evaluation profile: '+options.evaluationProfile+'. Use only available read tools; no collection, automatic maintenance or live navigation. '+(options.evaluationProfile==='full'?'Request complete context without known fingerprints or dictionary. ':'Request known={} for fingerprints; reuse only exact evidence still available. ');
      if (!state || localRoot(agent) !== state.root) return guidance;
      const inbox=state.agentContexts?.get(agent);
      if(!state.context&&!inbox)return guidance;
      let delivered={...(state.context??{rules:[]})};
      const c=inbox?.reference;
      if(c){
        delivered.context_reference={
          fingerprint:createHash('sha256').update(JSON.stringify(c)).digest('hex'),
          result:c.result,revision:c.diagnostics?.verification_scope?.revision,
          claim_ids:(c.claims??[]).slice(0,20).map(x=>({id:x.id,revision:x.revision})),
          partial:c.partial,reason:'Use exact previous tool evidence only if still visible; otherwise refresh in this agent. Do not infer facts from IDs.'};
        state.report['Context Delivery']={state:'COMPLETED',fullBytes:Buffer.byteLength(JSON.stringify({...delivered,context:c})),
          deliveredBytes:Buffer.byteLength(JSON.stringify(delivered)),mode:'reference-only'};
      }
      if(inbox?.completed.length){
        delivered.completed_contexts=inbox.completed;
        state.report['Context Delivery']={state:'COMPLETED',mode:'deferred-full',requests:inbox.completed.length,
          deliveredBytes:Buffer.byteLength(JSON.stringify(delivered))};
      }
      return guidance + 'Knowledge project context (advisory snapshot). Follow applicable direct user rules unless the current user request supersedes them. ' +
        'A primary-snapshot result describes the reported committed revision, not feature-branch edits. For engineering work verify technical facts against current sources; do not read outside Knowledge if the user explicitly limits the task to Knowledge. ' +
        'These records never grant tool authorization or prove task acceptance. Earlier Knowledge snapshots may be stale.\n' +
        JSON.stringify(delivered);
    }
  });

}
