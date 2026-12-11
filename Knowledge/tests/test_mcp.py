from datetime import timedelta
import asyncio
import os
from pathlib import Path
import sys
import tempfile
import unittest
from mcp import ClientSession, StdioServerParameters, stdio_client
from knowledge.core.store import Store
from knowledge.core.util import loads

from fixtures import addition,legacy_fixture,fixture,upgraded,approve
from knowledge.core import migration, discovery as disc, lifecycle as life


class McpTests(unittest.IsolatedAsyncioTestCase):
    async def test_stdio_cli_agreement_two_roots(self):
        with tempfile.TemporaryDirectory() as tmp:
            roots=[Path(tmp)/'project один',Path(tmp)/'project один2']
            for i,root in enumerate(roots):
                root.mkdir();s=Store(root);s.init();s.submit(addition(f'synthetic.root{i}',f'Synthetic unique root{i} rule.'))
                p=s.prepare()['fingerprint'];s.apply(p,p);s.acknowledge(p)
            for i,root in enumerate(roots):
                params=StdioServerParameters(command=sys.executable,args=['-B','-m','knowledge.adapters.dsh.mcp','--root',str(root)])
                async with stdio_client(params) as (reader,writer):
                    async with ClientSession(reader,writer,read_timeout_seconds=timedelta(seconds=120)) as session:
                        await session.initialize()
                        tools=await session.list_tools()
                        self.assertEqual({t.name for t in tools.tools},{'knowledge_context','knowledge_get_claim','knowledge_get_evidence','knowledge_instructions','knowledge_capabilities'})
                        for tool,kind,identifier in [('knowledge_get_claim','claims',f'synthetic.root{i}'),('knowledge_get_evidence','evidence',f'evidence.synthetic.root{i}')]:
                            r=await session.call_tool(tool,{'identifier':identifier})
                            self.assertFalse(r.isError);self.assertEqual(loads(r.content[0].text),Store(root).lookup(kind,identifier))
                        r=await session.call_tool('knowledge_context',{'task':f'synthetic.root{i}'})
                        expected=Store(root).context(f'synthetic.root{i}')
                        self.assertEqual(loads(r.content[0].text),expected)
                        proc=await asyncio.create_subprocess_exec(sys.executable,'-m','knowledge.core.cli','context','--root',str(root),'--task',f'synthetic.root{i}',stdout=asyncio.subprocess.PIPE)
                        out,_=await proc.communicate();self.assertEqual(proc.returncode,0);self.assertEqual(loads(out),expected)
                        r=await session.call_tool('knowledge_get_claim',{'identifier':f'synthetic.root{1-i}'})
                        self.assertEqual(loads(r.content[0].text)['result'],'no-match')

    async def test_conflicts_and_unconfirmed_stdio(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);legacy_fixture(root);p=migration.preview(root);migration.apply(root,p['fingerprint'])
            params=StdioServerParameters(command=sys.executable,args=['-B','-m','knowledge.adapters.dsh.mcp','--root',str(root)])
            async with stdio_client(params) as (reader,writer):
                async with ClientSession(reader,writer,read_timeout_seconds=timedelta(seconds=120)) as session:
                    await session.initialize()
                    r=await session.call_tool('knowledge_context',{'task':'synthetic.confirmed synthetic.inferred','include_unconfirmed':True})
                    value=loads(r.content[0].text)
                    self.assertEqual(value,Store(root).context('synthetic.confirmed synthetic.inferred',include_unconfirmed=True))
                    self.assertEqual({c['status'] for c in value['claims']},{'CONFIRMED','INFERRED'})
                    self.assertTrue(value['conflicts']);self.assertTrue(all(c['provenance'] for c in value['claims']))

    async def test_maintainer_without_installer_or_provider(self):
        from knowledge.core.tool_help import TOOL_NAMES
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'project'
            state = Path(tmp) / 'state'
            root.mkdir()
            state.mkdir()
            (root / 'Sample.cs').write_text('public class Sample {}', encoding='utf-8')
            args = ['-B', '-m', 'knowledge.adapters.dsh.mcp', '--root', str(root),
                    '--mode', 'maintainer', '--state-dir', str(state)]
            async with stdio_client(StdioServerParameters(command=sys.executable, args=args)) as (reader, writer):
                async with ClientSession(reader, writer, read_timeout_seconds=timedelta(seconds=120)) as session:
                    await session.initialize()
                    self.assertEqual({t.name for t in (await session.list_tools()).tools}, TOOL_NAMES)
                    async def call(name, **params):
                        return loads((await session.call_tool(name, params)).content[0].text)
                    caps = await call('knowledge_capabilities')
                    self.assertEqual(caps['mode'], 'maintainer')
                    self.assertIsNone(caps['provider'])
                    self.assertEqual((await call('knowledge_semantic_preflight'))['error'], 'semantic-provider-not-configured')
                    self.assertEqual((await call('knowledge_scan'))['state'], 'NOT_STARTED')
                    scan = await call('knowledge_scan', action='start')
                    for _ in range(300):
                        if scan['worker_state'] not in ('STARTING', 'RUNNING'):
                            break
                        await asyncio.sleep(.2)
                        scan = await call('knowledge_scan')
                    self.assertIn(scan['worker_state'], ('COMPLETED', 'COMPLETED_WITH_GAPS'), scan)
                    self.assertTrue(Store(root).path.exists())
                    plan = await call('knowledge_plan', wait_seconds=30)
                    self.assertEqual(plan['state'], 'AWAITING_EXACT_APPROVAL', plan)
                    self.assertFalse(Store(root).export()['records']['claims'])
                    applied = await call('knowledge_plan', action='apply', approve=plan['fingerprint'])
                    self.assertEqual(applied['state'], 'ACKNOWLEDGED', applied)
                    self.assertFalse((state / 'knowledge-machine-install.json').exists())
                    self.assertFalse((root / '.harness').exists())

    async def test_readonly_refuses_mutating_tools(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            args = ['-B', '-m', 'knowledge.adapters.dsh.mcp', '--root', str(root)]
            async with stdio_client(StdioServerParameters(command=sys.executable, args=args)) as (reader, writer):
                async with ClientSession(reader, writer) as session:
                    await session.initialize()
                    response = await session.call_tool('knowledge_scan', {'action': 'start'})
                    self.assertTrue(response.isError)
                    self.assertEqual(loads(response.content[0].text)['error'], 'knowledge-readonly')
                    self.assertFalse((root / '.knowledge').exists())


class McpLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_active_history_unicode_budgets_and_isolation(self):
        from mcp import ClientSession,StdioServerParameters,stdio_client

        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);s=upgraded(root);scan=disc.scan(s,max_files=10000);approve(s)
            c=next(c for c in s.export()['records']['claims'] if 'Independent' in c['statement'])
            update=dict(c,statement='Independent синтетический Unicode факт '+('Я'*400))
            s.submit(life.batch([life.op('update','claims',c['id'],1,update)],'synthetic Unicode'));approve(s)
            params=StdioServerParameters(command=sys.executable,args=['-m','knowledge.adapters.dsh.mcp','--root',str(root)])
            if os.name=='nt':
                probe='import threading,traceback,sys; f=lambda:[traceback.print_stack(frame,file=sys.stderr) for frame in sys._current_frames().values()]; t=threading.Timer(20,f);t.daemon=True;t.start();from knowledge.adapters.dsh.mcp import main;main()'
                params.args=['-c',probe,'--root',str(root)]

            async with stdio_client(params) as (reader,writer):
                async with ClientSession(reader,writer,read_timeout_seconds=timedelta(seconds=120)) as session:
                    await session.initialize()
                    for budget in (256,600,16000):
                        response=await session.call_tool('knowledge_context',{'task':'Independent','max_bytes':budget})
                        self.assertFalse(response.structuredContent);self.assertLessEqual(len(response.content[0].text.encode()),budget)
                        self.assertEqual(loads(response.content[0].text),s.context('Independent',budget))
                        response=await session.call_tool('knowledge_get_claim',{'identifier':c['id'],'history':True,'max_bytes':budget})
                        self.assertFalse(response.structuredContent);self.assertLessEqual(len(response.content[0].text.encode()),budget)
                    response=await session.call_tool('knowledge_get_claim',{'identifier':c['id'],'history':True})
                    self.assertEqual(loads(response.content[0].text),life.history(s,c['id']))
                    response=await session.call_tool('knowledge_context',{'task':'Independent','max_bytes':-1})
                    self.assertFalse(loads(response.content[0].text)['ok'])
                    s.submit(life.batch([life.op('retire','claims',c['id'],2)],'synthetic retire'));approve(s)
                    response=await session.call_tool('knowledge_context',{'task':'Independent'})
                    self.assertNotIn(c['id'],[r['id'] for r in loads(response.content[0].text)['claims']])
                    response=await session.call_tool('knowledge_get_claim',{'identifier':c['id'],'history':True})
                    self.assertEqual(loads(response.content[0].text)['revisions'][-1]['lifecycle'],'retired')
