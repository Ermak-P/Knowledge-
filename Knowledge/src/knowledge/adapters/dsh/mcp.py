"""Single stdio MCP adapter for DSH; explicit local access policy."""
import argparse
import asyncio
from pathlib import Path
import sys
from typing import Literal
from mcp.server.fastmcp import Context, FastMCP
from mcp.server.fastmcp.exceptions import ToolError
from mcp.types import CallToolResult, TextContent
from pydantic import ValidationError
from ...core.access import consumer_scope, readonly
from ...core.util import KnowledgeError, canonical_json, require
from ...core.store import Store
from ...core.diagnostic_contract import Section, SECTIONS

from ...core.tool_help import TOOL_NAMES, READ_TOOLS


from . import read_contract


def result(value,max_bytes=16000):
    payload=read_contract.bounded_text(value,max_bytes)
    from ...core.util import loads
    return CallToolResult(content=[TextContent(type='text',text=payload)],isError=loads(payload).get('ok') is False,
                          structuredContent=None)


class KnowledgeServer(FastMCP):
    def __init__(self, consumer):
        self.consumer = consumer
        super().__init__('knowledge')

    async def list_tools(self):
        tools = await super().list_tools()
        if self.consumer:
            tools = [tool for tool in tools if tool.name in READ_TOOLS]
        for tool in tools:
            if tool.name == 'knowledge_scan_diagnostics':
                tool.inputSchema['allOf'] = [{
                    'if': {'properties': {'section': {'const': 'candidate'}}, 'required': ['section']},
                    'then': {'required': ['candidate'], 'properties': {'candidate': {'type': 'string'}}},
                }]
        return tools

    async def call_tool(self, name, arguments):
        budget = arguments.get('max_bytes', 16000)
        available = {tool.name: tool for tool in await self.list_tools()}
        try:
            if name in TOOL_NAMES - READ_TOOLS and (self.consumer):
                raise KnowledgeError('knowledge-readonly', {'mode': 'readonly', 'next_invocation': {'tool': 'knowledge_capabilities'}})
            require(name in available, 'unknown-tool', {'next_invocation': {'tool': 'knowledge_capabilities'}})
            schema = available[name].inputSchema
            extra = sorted(set(arguments) - schema['properties'].keys())
            require(not extra, 'invalid-tool-arguments', {'unexpected_arguments': extra,
                    'next_invocation': {'tool': 'knowledge_instructions', 'arguments': {'tool': name}}})
            return await super().call_tool(name, arguments)
        except KnowledgeError as error:
            return result({'ok': False, 'error': error.code, 'details': error.details}, budget)
        except ToolError as error:
            cause = error.__cause__
            if isinstance(cause, ValidationError):
                fields = [{'argument': '.'.join(map(str, item['loc'])), 'reason': item['type']}
                          for item in cause.errors(include_url=False, include_context=False, include_input=False)[:5]]
                return result({'ok': False, 'error': 'invalid-tool-arguments',
                               'details': {'fields': fields, 'retryable_with_corrected_arguments': True,
                                           'next_invocation': {'tool': 'knowledge_instructions', 'arguments': {'tool': name}}}}, budget)
            return result({'ok': False, 'error': 'backend-execution-failed',
                           'details': {'next_action': 'Inspect durable status before repeating a mutation.'}}, budget)


def create_server(root, *, mode='readonly', state_dir=None, shared_root=None, primary_context=False):
    from ...core.project import Project, safe_path
    from ...core.project_commands import resolve_root, runtime_at
    require(mode in ('readonly', 'maintainer'), 'invalid-access-mode')
    consumer = mode == 'readonly'
    with consumer_scope(consumer):
        workspace = Project(root).root
        if not consumer:
            require(workspace == resolve_root(workspace), 'explicit-git-workspace-root-required')
    require(consumer or state_dir is not None, 'knowledge-state-directory-required')
    runtime = runtime_at(state_dir) if state_dir is not None else None
    if runtime is not None:
        require(not workspace.is_relative_to(runtime) and not runtime.is_relative_to(workspace),
                'runtime-and-project-must-be-separate')
    shared_root = safe_path(Path(shared_root).absolute()) if shared_root is not None else (runtime / 'shared' if runtime else None)
    server = KnowledgeServer(consumer)

    @server.resource('knowledge://machine/capabilities-v2',mime_type='application/json')
    def registered_capabilities():
        """Static discovery contract. No project access and no permission grant."""
        read_only = consumer
        return canonical_json({'contract': 'knowledge-machine-v2', 'tools': sorted(READ_TOOLS if read_only else TOOL_NAMES),
                               'mode': 'readonly' if read_only else 'maintainer'})

    async def invoke(fn, max_bytes):
        return result(await asyncio.to_thread(read_contract.run,fn,workspace,max_bytes,consumer),max_bytes)

    @server.tool()
    async def knowledge_context(task: str, ctx: Context, max_bytes: int = 16000, max_items: int = 10, include_unconfirmed: bool = False, source_paths: list[str] | None = None, role: str | None = None, known: dict[str,str] | None = None, use_dictionary: bool = False) -> CallToolResult:
        """Read bounded project context. Optional role (planning/testing/coding/refactoring/verification/reviewing/discovery), known exact client-held claim fingerprints for delta delivery, and use_dictionary for reviewed alias expansion. Optional source_paths: up to 32 exact repo-relative C# paths (optional #L<one-based line>) from navigation; hints, not proof. Lexical declarations do not resolve conditional compilation; use knowledge_symbols for bound symbols. Diagnostics identify withheld matches; documented excerpts prove only registered document text, not implementation. No mutation."""
        return await invoke(lambda r: read_contract.context(r,task,max_bytes,max_items,include_unconfirmed,source_paths,primary_context,role,known,use_dictionary), max_bytes)

    @server.tool()
    async def knowledge_symbols(query: str, ctx: Context, configuration: str = 'Debug', target: str = 'net10.0',
                                solution: str | None = None, project: str | None = None, source_path: str | None = None,
                                direction: str = 'both', depth: int = 2, max_items: int = 20, max_bytes: int = 16000, scope: str = 'primary', compare_providers: bool = False) -> CallToolResult:
        """Read exact Roslyn symbols and up to two hops of source-bound relationships in an optional verified primary index. No mutation; missing/partial coverage is not proof of absence."""
        from ...core.semantic_index import query as search
        return await invoke(lambda r: search(Store(r),query,configuration=configuration,target=target,solution=solution,
            project=project,source_path=source_path,direction=direction,depth=depth,max_items=max_items,max_bytes=max_bytes,scope_kind=scope),max_bytes)

    @server.tool()
    async def knowledge_impact(ctx: Context, query: str | None = None, source_paths: list[str] | None = None,
                               base: str | None = None, head: str | None = None, configuration: str = 'Debug',
                               target: str = 'net10.0', solution: str | None = None, scope: str = 'primary',
                               depth: int = 4, max_items: int = 30, max_bytes: int = 24000) -> CallToolResult:
        """Conservative static change impact: symbols, project consumers, public contracts, reviewed trace links and NUnit test candidates. No runtime coverage or absence proof."""
        from ...core.engineering_analysis import impact
        return await invoke(lambda r: impact(Store(r),query,source_paths,base,head,configuration=configuration,target=target,solution=solution,scope_kind=scope,depth=depth,max_items=max_items,max_bytes=max_bytes),max_bytes)

    @server.tool()
    async def knowledge_tests(ctx: Context, query: str = '', configuration: str = 'Debug', target: str = 'net10.0',
                              solution: str | None = None, scope: str = 'primary', max_items: int = 20, max_bytes: int = 16000) -> CallToolResult:
        """Read compiler-bound NUnit tests, static dependencies and scoped operator-imported NUnit XML observations. Possible flakiness is not a diagnosis; no actual coverage inferred."""
        from ...core.engineering_analysis import test_knowledge
        return await invoke(lambda r: test_knowledge(Store(r),query,configuration=configuration,target=target,solution=solution,scope_kind=scope,max_items=max_items,max_bytes=max_bytes),max_bytes)

    @server.tool()
    async def knowledge_traceability(ctx: Context, query: str = '', include_history: bool = False,
                                     max_items: int = 30, max_bytes: int = 16000) -> CallToolResult:
        """Read reviewed, versioned Confluence/claim/implementation/test/decision links with source freshness and coverage gaps. No mutation."""
        from ...core.engineering_records import trace
        return await invoke(lambda r: trace(Store(r),query,include_history=include_history,max_items=max_items,max_bytes=max_bytes),max_bytes)

    @server.tool()
    async def knowledge_decisions(ctx: Context, query: str = '', status: str = 'active', history: bool = False,
                                  max_items: int = 20, max_bytes: int = 16000) -> CallToolResult:
        """Read scoped architecture decisions, reasons, constraints, rejected alternatives, provenance and review conditions. No mutation or inferred approval."""
        from ...core.engineering_records import decisions
        return await invoke(lambda r: decisions(Store(r),query,status=status,history=history,max_items=max_items,max_bytes=max_bytes),max_bytes)

    @server.tool()
    async def knowledge_overlay(ctx: Context, query: str = '', max_items: int = 20, max_bytes: int = 16000) -> CallToolResult:
        """Read ephemeral primary/feature/staged/dirty changes with current file hashes and lexical C# hints. Never canonical facts; query again after edit or branch change."""
        from ...core.feature_overlay import overlay
        return await invoke(lambda r: overlay(Store(r),query,max_items=max_items,max_bytes=max_bytes),max_bytes)

    @server.tool()
    async def knowledge_dictionary(ctx: Context, query: str = '', history: bool = False, max_items: int = 20, max_bytes: int = 16000) -> CallToolResult:
        """Read project-local reviewed domain terminology, aliases, source freshness and ambiguous mappings."""
        from ...core.engineering_intelligence import dictionary
        return await invoke(lambda r: dictionary(Store(r),query,history=history,max_items=max_items,max_bytes=max_bytes),max_bytes)

    @server.tool()
    async def knowledge_architecture(ctx: Context, query: str = '', configuration: str = 'Debug', target: str = 'net10.0', solution: str | None = None, scope: str = 'primary', max_items: int = 30, max_bytes: int = 24000) -> CallToolResult:
        """Read static architecture map grouped by projects and cross-project compiler relationships with source proof; no runtime inference."""
        from ...core.engineering_intelligence import architecture
        return await invoke(lambda r: architecture(Store(r),query,configuration=configuration,target=target,solution=solution,scope=scope,max_items=max_items,max_bytes=max_bytes),max_bytes)

    @server.tool()
    async def knowledge_runtime(ctx: Context, query: str = '', max_items: int = 20, max_bytes: int = 16000) -> CallToolResult:
        """Read explicit window-scoped monitoring observations, Git revision, source and reviewed target links; not live or independently verified."""
        from ...core.engineering_intelligence import runtime
        return await invoke(lambda r: runtime(Store(r),query,max_items=max_items,max_bytes=max_bytes),max_bytes)

    @server.tool()
    async def knowledge_gaps(ctx: Context, query: str = '', configuration: str = 'Debug', target: str = 'net10.0', solution: str | None = None, max_items: int = 30, max_bytes: int = 20000, cursor: str | None = None) -> CallToolResult:
        """Find known coverage gaps and stale evidence. Follow next_cursor to check remaining claims and details_cursor for omitted findings (same filters); restart without cursor if stale. Not proof of absence."""
        from ...core.engineering_intelligence import gaps
        return await invoke(lambda r: gaps(Store(r),query,configuration=configuration,target=target,solution=solution,max_items=max_items,max_bytes=max_bytes,cursor=cursor),max_bytes)

    @server.tool()
    async def knowledge_get_claim(identifier: str, ctx: Context, history: bool = False, max_bytes: int = 16000) -> CallToolResult:
        """Read a stable claim or its lifecycle history."""
        from ...core.lifecycle import history as read_history
        return await invoke(lambda r: read_history(Store(r), identifier) if history else Store(r).lookup('claims', identifier), max_bytes)

    @server.tool()
    async def knowledge_get_evidence(identifier: str, ctx: Context, max_bytes: int = 16000) -> CallToolResult:
        """Read evidence without changing canonical knowledge."""
        return await invoke(lambda r: Store(r).lookup('evidence', identifier), max_bytes)

    @server.tool()
    async def knowledge_instructions(ctx: Context, tool: str | None = None, name: str | None = None, max_bytes: int = 12000, environment: dict | None = None) -> CallToolResult:
        """List packaged help with no arguments, get a tool overview by tool, or look up a named project instruction."""
        from ...core.operations import lookup
        from ...core.tool_help import builtin, discovery_hint
        import platform
        available = READ_TOOLS if consumer else TOOL_NAMES
        help_result = builtin(tool, name, available)
        if help_result is not None:
            return result(help_result, max_bytes)
        if name is None:
            return result({'ok': False, 'error': 'unknown-instruction-tool', 'details': {'next_invocation': {}}}, max_bytes)
        return await invoke(lambda r: discovery_hint(
            lookup(r, {'tool': tool, 'name': name}, {'machine': platform.node(), 'os': sys.platform, **(environment or {})},
                   shared=shared_root, max_bytes=max_bytes), tool, available), max_bytes)

    @server.tool()
    async def knowledge_capabilities(ctx:Context,max_bytes:int=16000)->CallToolResult:
        """Preflight actual registered backend capabilities. Grants no tool permission."""
        def read(r):
            from ...core.project_commands import scan_binding
            from ...core.project import Project
            if readonly():
                return {'ok': True, 'contract': 'knowledge-machine-v2', 'tools': sorted(READ_TOOLS),
                        'mode': 'readonly', 'root': str(r), 'semantic_provider_contacted': False}
            binding, provider = scan_binding(runtime, Project(r))
            return {'ok':True,'contract':'knowledge-machine-v2','tools':sorted(TOOL_NAMES),'mode':'maintainer',
                    'scan_actions':['start','status','resume','fresh','cancel','recover'],
                    'plan_actions':['prepare','rebuild','status','cancel','resume','apply','recover'],
                    'diagnostic_sections':list(SECTIONS),
                    'plan_deduplication':'exact-utf8-v1','plan_formats':[2],
                    'candidate_actions':['submit','prepare','rebuild','apply','recover'],
                    'source_kinds':['git','confluence'],'confluence_actions':['register_snapshot','inventory','related','snapshot','observe','failure','analyze','resume_analysis','confirm_deleted','gc','scope','start','status','progress','diagnostics','next','complete_work','terms','retry','finish'],
                    'confluence_snapshot_integrity':'locally-verified; live MCP access is not independently attested',
                    'provider':{**{k:provider[k] for k in ('endpoint','model','evidence')}, 'reference':binding['provider_reference']} if provider else None,
                    'semantic_provider_contacted':False,'root':str(r),
                    'permissions':'Host-enforced per tool. Registration/discovery is not authorization. A denied tool is a host permission failure.',
                    'missing_capability_action':'Restart the Knowledge MCP and rediscover tools.'}
        return await invoke(read,max_bytes)

    @server.tool()
    async def knowledge_scan(ctx:Context,action:Literal['start','status','resume','fresh','cancel','recover']='status',scope:Literal['full','incremental']='full',
                             max_files:int=100,base:str|None=None,head:str|None=None,upgrade_approval:str|None=None,migration_approval:str|None=None,observed_scan_id:str|None=None,max_bytes:int=16000,scan_id:str|None=None)->CallToolResult:
        """Manage a durable scan. Recover requires scan_id from diagnostics scans."""
        def call(r):
            from ...core.project_commands import execute
            value={'action':'start' if action in ('resume','fresh') else action,'max_files':max_files}
            if action in ('resume','fresh'):value[action]=True
            if scan_id is not None:value['recovery_of']=scan_id
            for key,item in (('base',base),('head',head),('upgrade_approval',upgrade_approval),('migration_approval',migration_approval),('observed_scan_id',observed_scan_id)):
                if item is not None:value[key]=item
            return execute(scope,runtime,r,value)
        return await invoke(call,max_bytes)

    @server.tool()
    async def knowledge_scan_diagnostics(ctx:Context,scope:Literal['full','incremental']='full',section:Section='failures',
                                         cursor:int=0,limit:int=20,max_bytes:int=16000,group:str|None=None,candidate:str|None=None,operation:int|None=None,plan:str|None=None,collection:str|None=None,scan_id:str|None=None)->CallToolResult:
        """Use candidates to discover IDs and candidate to inspect one. Use instructions (tool=knowledge_scan_diagnostics, name=sections) for argument rules."""
        from ...core.diagnostic_pages import diagnostics
        return await invoke(lambda r:diagnostics(runtime,r,scope,section,cursor,limit,max_bytes,group,candidate,operation,plan,collection,scan_id),max_bytes)

    @server.tool()
    async def knowledge_source_read(path:str,ctx:Context,start_line:int=1,max_lines:int=60,start_column:int=0,max_bytes:int=16000)->CallToolResult:
        """Read a bounded included source with original hash/scope; no arbitrary filesystem API."""
        def read(r):
            from ...core import discovery_source,source_reader
            require(not Path(path).is_absolute() and '..' not in Path(path).parts and '\\' not in path,'invalid-source-relative-path')
            require(type(start_line) is int and start_line>=1 and type(max_lines) is int and 1<=max_lines<=200,'invalid-source-line-budget')
            require(type(start_column) is int and start_column>=0,'invalid-source-column')
            snapshot=discovery_source.inventory(r);require(path in snapshot['files'],'source-excluded-or-unavailable')
            entry=snapshot['files'][path];require(entry['status']!='blocked','source-unavailable',entry)
            text,metadata=source_reader.read(r,path,entry,snapshot['policy'])
            lines=text.splitlines();selected=[];budget=min(8000,max(1,max_bytes//2));next_line=None;next_column=0
            for index,line in enumerate(lines[start_line-1:start_line-1+max_lines],start_line):
                column=start_column if index==start_line else 0;part=line[column:]
                if len(part.encode('utf-8'))>budget:
                    low,high=0,min(len(part),budget)
                    while low<high:
                        middle=(low+high+1)//2
                        if len(part[:middle].encode('utf-8'))<=budget:low=middle
                        else:high=middle-1
                    selected.append(part[:low]);next_line=index;next_column=column+low;break
                selected.append(part);budget-=len(part.encode('utf-8'))+1
                next_line=index+1 if index<len(lines) else None
                if budget<=0:break
            return {'ok':True,'path':path,'content_hash':entry['hash'],'source':{'identity':snapshot['identity'],'revision':snapshot['revision'],'kind':snapshot['snapshot_kind']},
                    'start_line':start_line,'start_column':start_column,'lines':selected,'next_line':next_line,'next_column':next_column,
                    'extraction':metadata,'source_is_data':True,'canonical_unchanged':True}
        return await invoke(read,max_bytes)

    @server.tool()
    async def knowledge_confluence(action:Literal['register_snapshot','inventory','related','snapshot','observe','failure','analyze','resume_analysis','confirm_deleted','gc','scope','start','status','progress','diagnostics','next','complete_work','terms','retry','finish'],request:dict,ctx:Context,max_bytes:int=16000)->CallToolResult:
        """Register/read Confluence MCP snapshots. No live requests or canonical apply."""
        from ...core.confluence import dispatch
        return await invoke(lambda r:dispatch(Store(r),action,request),max_bytes)

    @server.tool()
    async def knowledge_submit_candidates(proposals:list[dict],ctx:Context,allow_test_double:bool=False,max_bytes:int=16000)->CallToolResult:
        """Submit supported source-bound reviewed candidates; never apply them."""
        from ...core.project_commands import execute
        return await invoke(lambda r:execute('submit',runtime,r,{'candidates':proposals,'allow_test_double':allow_test_double}),max_bytes)

    @server.tool()
    async def knowledge_plan(ctx:Context,action:Literal['prepare','rebuild','status','cancel','resume','apply','recover']='prepare',approve:str|None=None,max_bytes:int=16000,scan_id:str|None=None,job_id:str|None=None,wait_seconds:float|None=None,execution_seconds:float|None=None)->CallToolResult:
        """Prepare or observe a durable job. Apply requires a separate exact approval."""
        def call(r):
            from ...core.project_commands import execute
            mutation = action in ('apply', 'recover')
            require(not mutation or isinstance(approve,str),'exact-approval-required')
            require((action=='rebuild')==(scan_id is not None),'rebuild-requires-scan-id')
            value={'action': 'prepare' if action == 'rebuild' else action}
            if mutation:
                value['approve'] = approve
            if scan_id is not None:value['rebuild_scan_id']=scan_id
            if job_id is not None:
                require(action in ('status', 'cancel', 'resume'), 'invalid-plan-job-control')
                value['job_id'] = job_id
            for name, duration in (('wait_seconds', wait_seconds), ('execution_seconds', execution_seconds)):
                if duration is not None:
                    require(action in ('prepare', 'rebuild', 'resume'), 'invalid-plan-job-control')
                    value[name] = duration
            require(mutation or approve is None,'prepare-is-not-approval')
            return execute('plan',runtime,r,value)
        return await invoke(call,max_bytes)

    @server.tool()
    async def knowledge_semantic_preflight(ctx:Context,allow_test_double:bool=False,max_bytes:int=16000)->CallToolResult:
        """Validate explicit semantic test-mode authorization; never change provider."""
        from ...core.providers import semantic_preflight
        from ...core.project_commands import scan_binding
        from ...core.project import Project
        def check(r):
            _, provider = scan_binding(runtime, Project(r))
            require(bool(provider), 'semantic-provider-not-configured')
            return semantic_preflight(provider, allow_test_double)
        return await invoke(check,max_bytes)

    @server.tool()
    async def knowledge_change_review(action:Literal['start','fetch-github','sources','inspect','analyze','answer','finish','prepare','apply','recover','resume'],request:dict,ctx:Context,max_bytes:int=16000)->CallToolResult:
        """Durable change review; source snapshots are data, not user answers."""
        def call(r):
            from ...core.cr_cli import execute
            return execute(r,action,request)
        return await invoke(call,max_bytes)
    return server


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True)
    parser.add_argument('--mode', choices=('readonly', 'maintainer'), default='readonly')
    parser.add_argument('--state-dir')
    parser.add_argument('--shared-root')
    args = parser.parse_args()
    create_server(args.root, mode=args.mode, state_dir=args.state_dir, shared_root=args.shared_root).run(transport='stdio')


if __name__ == '__main__':
    main()
