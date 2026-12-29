from datetime import timedelta
from contextlib import asynccontextmanager
import asyncio
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from mcp import ClientSession, StdioServerParameters, stdio_client
from knowledge.core.store import Store
from knowledge.core.util import loads

from fixtures import addition,approve
from confluence_fixtures import document, proposal
from cr_fixtures import project, decisions
from knowledge.core import lifecycle as life


class McpTests(unittest.IsolatedAsyncioTestCase):
    @asynccontextmanager
    async def readonly_session(self,index=0):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/('project один'+str(index));root.mkdir()
            s=Store(root);s.init()
            value=addition(f'synthetic.root{index}',f'Synthetic unique root{index} rule.')
            source=root/'Fixture.cs';source.write_bytes(value['operations'][0]['payload']['statement'].encode())
            value['operations'][1]['payload']['content_hash']='sha256:'+hashlib.sha256(source.read_bytes()).hexdigest()
            s.submit(value);approve(s)
            params=StdioServerParameters(command=sys.executable,args=['-B','-m','knowledge.adapters.dsh.mcp','--root',str(root)])
            async with stdio_client(params) as (reader,writer):
                async with ClientSession(reader,writer,read_timeout_seconds=timedelta(seconds=120)) as session:
                    await session.initialize()
                    yield s,root,session

    async def test_readonly_mcp_exposes_only_consumer_tools(self):
        async with self.readonly_session() as (_,_,session):
            tools=await session.list_tools()
            self.assertEqual({t.name for t in tools.tools},{'knowledge_context','knowledge_get_claim','knowledge_get_evidence','knowledge_instructions','knowledge_capabilities','knowledge_symbols','knowledge_impact','knowledge_tests','knowledge_traceability','knowledge_decisions','knowledge_overlay','knowledge_dictionary','knowledge_architecture','knowledge_runtime','knowledge_gaps'})

    async def test_native_read_shares_mcp_catalog_and_contract(self):
        from knowledge.adapters.dsh.native_read import call, catalog
        async with self.readonly_session() as (s, root, session):
            generated = json.loads((Path(__file__).resolve().parents[1] / 'dsh/read-tools.json').read_text(encoding='utf8'))
            self.assertEqual(generated, await catalog(root))
            self.assertNotIn('role', next(t for t in generated if t['name']=='knowledge_context')['inputSchema']['properties'])
            requests = [
                ('knowledge_capabilities', {}),
                ('knowledge_symbols', {'query':'Synthetic'}),
                ('knowledge_impact', {'query':'Synthetic'}),
                ('knowledge_tests', {'query':'Synthetic'}),
                ('knowledge_traceability', {'query':'Synthetic'}),
                ('knowledge_decisions', {'query':'NUnit'}),
                ('knowledge_overlay', {}),
                ('knowledge_dictionary', {}),
                ('knowledge_architecture', {}),
                ('knowledge_runtime', {}),
                ('knowledge_gaps', {}),
                ('knowledge_context', {'task':'synthetic.root0','known':{}}),
                ('knowledge_context', {'task': 'synthetic.root0'}),
                ('knowledge_get_claim', {'identifier': 'synthetic.root0'}),
                ('knowledge_get_evidence', {'identifier': 'evidence.synthetic.root0'}),
                ('knowledge_instructions', {}),
                ('knowledge_context', {'task': 'synthetic.root0', 'root': 'other'}),
                ('knowledge_plan', {}),
            ]
            before = s.export()
            for tool, args in requests:
                with self.subTest(tool=tool, args=args):
                    native = await call(root, {'tool': tool, 'arguments': args})
                    external = await session.call_tool(tool, args)
                    self.assertEqual(native.isError, external.isError)
                    self.assertEqual(loads(native.content[0].text)['ok'], loads(external.content[0].text)['ok'])
                    if not native.isError:
                        self.assertEqual(native.content[0].text, external.content[0].text)
            self.assertEqual(before, s.export())

    async def test_stdio_matches_backend(self):
        async with self.readonly_session() as (s,_,session):
            for tool,kind,identifier in [('knowledge_get_claim','claims','synthetic.root0'),('knowledge_get_evidence','evidence','evidence.synthetic.root0')]:
                with self.subTest(tool=tool):
                    r=await session.call_tool(tool,{'identifier':identifier})
                    self.assertFalse(r.isError)
                    self.assertEqual(loads(r.content[0].text),s.lookup(kind,identifier))
            r=await session.call_tool('knowledge_context',{'task':'synthetic.root0'})
            expected=s.context('synthetic.root0')
            self.assertEqual(loads(r.content[0].text),expected)
            self.assertEqual([c['id'] for c in expected['claims']],['synthetic.root0'])

    async def test_stdio_isolates_projects(self):
        async with self.readonly_session(0) as (_,_,first):
            async with self.readonly_session(1) as (_,_,second):
                for session,own,other in ((first,0,1),(second,1,0)):
                    with self.subTest(project=own):
                        response=await session.call_tool('knowledge_context',{'task':f'synthetic.root{own}'})
                        self.assertEqual([c['id'] for c in loads(response.content[0].text)['claims']],[f'synthetic.root{own}'])
                        response=await session.call_tool('knowledge_get_claim',{'identifier':f'synthetic.root{other}'})
                        self.assertEqual(loads(response.content[0].text)['result'],'no-match')

    async def test_stdio_source_hints_require_exact_paths_and_lines(self):
        async with self.readonly_session() as (_,_,session):
            args={'task':'unrelatedxyz','source_paths':['Fixture.cs']}
            hinted=await session.call_tool('knowledge_context',args)
            self.assertFalse(hinted.isError)
            self.assertEqual([c['id'] for c in loads(hinted.content[0].text)['claims']],['synthetic.root0'])
            for path in ('../Fixture.cs','C:/Fixture.cs','other/Fixture.cs','Fixture.cs.bak','file:///Fixture.cs','other\\Fixture.cs','Fixture.cs#L0','Fixture.cs#L../1'):
                with self.subTest(path=path):
                    response=await session.call_tool('knowledge_context',{**args,'source_paths':[path]})
                    if path=='other/Fixture.cs':
                        self.assertFalse(response.isError)
                        self.assertFalse(loads(response.content[0].text)['claims'])
                    else:self.assertTrue(response.isError)
            for line,expected_ids in ((1,['synthetic.root0']),(2,[])):
                with self.subTest(line=line):
                    response=await session.call_tool('knowledge_context',{**args,'source_paths':[f'Fixture.cs#L{line}']})
                    self.assertFalse(response.isError)
                    self.assertEqual([c['id'] for c in loads(response.content[0].text)['claims']],expected_ids)

    async def test_warm_stdio_retrieval_invalidates_changed_evidence(self):
        async with self.readonly_session() as (s,root,session):
            args={'task':'unrelatedxyz','source_paths':['Fixture.cs']}
            expected=s.context('synthetic.root0')
            await session.call_tool('knowledge_context',{'task':'synthetic.root0'})
            await session.call_tool('knowledge_context',args)
            source=root/'Fixture.cs';original=source.read_bytes()
            source.write_bytes(b'changed source')
            stale=await session.call_tool('knowledge_context',{'task':'synthetic.root0'})
            self.assertFalse(loads(stale.content[0].text)['claims'])
            stale=await session.call_tool('knowledge_context',args)
            value=loads(stale.content[0].text)
            self.assertFalse(value['claims'])
            self.assertIn('synthetic.root0',[c['id'] for c in value['diagnostics']['filtered']])
            source.write_bytes(original)
            restored=await session.call_tool('knowledge_context',{'task':'synthetic.root0'})
            self.assertEqual(loads(restored.content[0].text),expected)
            restored=await session.call_tool('knowledge_context',args)
            self.assertEqual(loads(restored.content[0].text),s.context('unrelatedxyz',source_paths=['Fixture.cs']))

    async def test_stdio_preserves_conflicts_and_unconfirmed_provenance(self):
        async with self.readonly_session() as (s,root,session):
            proof='sha256:'+hashlib.sha256((root/'Fixture.cs').read_bytes()).hexdigest()
            a=addition('synthetic.confirmed','Synthetic confirmed assertion.')
            b=addition('synthetic.inferred','Synthetic alternative assertion.','INFERRED')
            a['operations'][0]['payload']['conflicts_with']=['synthetic.inferred']
            b['operations'][0]['payload']['conflicts_with']=['synthetic.confirmed']
            b['operations'][0]['payload']['depends_on']=['synthetic.confirmed']
            for item in (a,b):item['operations'][1]['payload']['content_hash']=proof
            s.submit(life.batch(a['operations']+b['operations'],'reviewed conflicting assertions'));approve(s)
            args={'task':'synthetic.confirmed synthetic.inferred','include_unconfirmed':True}
            response=await session.call_tool('knowledge_context',args)
            value=loads(response.content[0].text)
            self.assertEqual(value,s.context(args['task'],include_unconfirmed=True))
            self.assertEqual({c['status'] for c in value['claims']},{'CONFIRMED','INFERRED'})
            self.assertTrue(value['conflicts']);self.assertTrue(all(c['provenance'] for c in value['claims']))

    async def test_stdio_context_and_history_obey_utf8_byte_budget(self):
        async with self.readonly_session() as (s,_,session):
            c=s.lookup('claims','synthetic.root0')['record']
            update=dict(c,statement='Independent синтетический Unicode факт '+('Я'*400))
            s.submit(life.batch([life.op('update','claims',c['id'],1,update)],'synthetic Unicode'));approve(s)
            for budget in (256,600,16000):
                with self.subTest(budget=budget):
                    response=await session.call_tool('knowledge_context',{'task':'Independent','max_bytes':budget})
                    self.assertFalse(response.structuredContent)
                    self.assertLessEqual(len(response.content[0].text.encode()),budget)
                    self.assertEqual(loads(response.content[0].text),s.context('Independent',budget))
                    response=await session.call_tool('knowledge_get_claim',{'identifier':c['id'],'history':True,'max_bytes':budget})
                    self.assertFalse(response.structuredContent)
                    self.assertLessEqual(len(response.content[0].text.encode()),budget)
            response=await session.call_tool('knowledge_get_claim',{'identifier':c['id'],'history':True})
            self.assertEqual(loads(response.content[0].text),life.history(s,c['id']))
            response=await session.call_tool('knowledge_context',{'task':'Independent','max_bytes':-1})
            self.assertFalse(loads(response.content[0].text)['ok'])

    async def test_stdio_retired_claim_remains_in_history_not_context(self):
        async with self.readonly_session() as (s,_,session):
            identifier='synthetic.root0'
            s.submit(life.batch([life.op('retire','claims',identifier,1)],'synthetic retire'));approve(s)
            response=await session.call_tool('knowledge_context',{'task':identifier})
            self.assertNotIn(identifier,[r['id'] for r in loads(response.content[0].text)['claims']])
            response=await session.call_tool('knowledge_get_claim',{'identifier':identifier,'history':True})
            self.assertEqual(loads(response.content[0].text)['revisions'][-1]['lifecycle'],'retired')

    async def test_maintainer_scan_rebuild_and_apply_without_provider(self):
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
                    self.assertEqual(caps['plan_formats'], [2])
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
                    read = await call('knowledge_source_read', path='Sample.cs')
                    self.assertTrue(read['ok'], read)
                    self.assertEqual(read['lines'], ['public class Sample {}'])
                    diagnostics = await call('knowledge_scan_diagnostics', section='coverage')
                    self.assertTrue(diagnostics['ok'], diagnostics)
                    self.assertIn('Sample.cs', [row['path'] for row in diagnostics['rows']])
                    registered = await call('knowledge_confluence', action='register_snapshot', request=document())
                    self.assertTrue(registered['ok'], registered)
                    proposals = [proposal(Store(root), registered['source'])]
                    submitted = await call('knowledge_submit_candidates', proposals=proposals)
                    self.assertEqual(submitted['added'], 1, submitted)
                    retry = await call('knowledge_submit_candidates', proposals=proposals)
                    self.assertEqual(retry['added'], 0, retry)
                    self.assertEqual(retry['results'][0]['candidate'],submitted['results'][0]['candidate'])
                    cancelled = await call('knowledge_plan', action='rebuild', scan_id=scan['scan_id'],
                                           wait_seconds=30, execution_seconds=1e-9)
                    self.assertEqual(cancelled['state'], 'CANCELLED', cancelled)
                    self.assertFalse(Store(root).export()['records']['claims'])
                    plan = await call('knowledge_plan', action='resume', job_id=cancelled['job_id'],
                                      wait_seconds=30, execution_seconds=60)
                    self.assertEqual(plan['job_id'],cancelled['job_id'])
                    self.assertEqual(plan['state'], 'AWAITING_EXACT_APPROVAL', plan)
                    self.assertTrue(plan['recovered_scan']['extraction_reused'])
                    self.assertFalse(Store(root).export()['records']['claims'])
                    applied = await call('knowledge_plan', action='apply', approve=plan['fingerprint'])
                    self.assertEqual(applied['state'], 'ACKNOWLEDGED', applied)
                    self.assertIn('cf.claim', [c['id'] for c in Store(root).export()['records']['claims']])
                    self.assertFalse((state / 'knowledge-machine-install.json').exists())
                    self.assertFalse((root / '.harness').exists())

    async def test_change_review_through_mcp(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, snapshot = project(tmp)
            state_dir = Path(tmp) / 'runtime'
            state_dir.mkdir()
            args = ['-B', '-m', 'knowledge.adapters.dsh.mcp', '--root', str(root),
                    '--mode', 'maintainer', '--state-dir', str(state_dir)]
            async with stdio_client(StdioServerParameters(command=sys.executable, args=args)) as (reader, writer):
                async with ClientSession(reader, writer, read_timeout_seconds=timedelta(seconds=120)) as session:
                    await session.initialize()
                    async def call(action, **request):
                        response = await session.call_tool('knowledge_change_review', {'action': action, 'request': request})
                        value = loads(response.content[0].text)
                        self.assertFalse(response.isError, value)
                        return value
                    review = await call('start', cr=snapshot['cr']['url'], pr=snapshot['pr']['url'])
                    sid = review['session']
                    review = await call('sources', session=sid, snapshot=snapshot, expected_revision=review['revision'])
                    # One decision covers the transport; workflow/replay tests cover multiple decisions.
                    review = await call('analyze', session=sid, items=decisions(snapshot)[:1], expected_revision=review['revision'])
                    while review['questions']:
                        question = review['questions'][0]
                        review = await call('answer', session=sid, question=question['id'],
                                            text='Preserve the independently owned contract.',
                                            delivery_id=question['id'], expected_revision=review['revision'])
                    review = await call('prepare', session=sid, expected_revision=review['revision'])
                    review = await call('apply', session=sid, approve=review['proposal']['plan'], expected_revision=review['revision'])
                    self.assertIn(review['state'], ('saved', 'partial_saved'))
                    self.assertEqual(len(review['receipt']['records']), 1)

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
