"""Regression coverage for context metadata work and unchanged trust boundaries."""
from pathlib import Path
from types import SimpleNamespace
import hashlib
import os
import stat
import tempfile
import unittest
from unittest.mock import patch

from knowledge.core import discovery, lifecycle, project
from knowledge.core import discovery_source
from knowledge.core.store import Store
from knowledge.core.util import KnowledgeError
from fixtures import addition, approve, initialized, legacy_addition, git


class ContextAndPathTests(unittest.TestCase):
    def test_missing_target_below_link_and_broken_link_still_rejected(self):
        with tempfile.TemporaryDirectory() as tmp,tempfile.TemporaryDirectory() as other:
            root=Path(tmp);outside=Path(other)
            store=Store(outside);store.init()
            try:
                (root/'link').symlink_to(outside,target_is_directory=True)
                (root/'broken').symlink_to(outside/'missing',target_is_directory=True)
                (outside/'.knowledge/evil').symlink_to(store.path)
            except OSError as e:
                self.skipTest('Platform does not permit creating test symlinks: '+str(e))
            for target in (root/'link'/'missing.cs',root/'broken',root/'broken'/'missing.cs'):
                with self.subTest(path=target),self.assertRaisesRegex(KnowledgeError,'linked-path'):
                    project.safe_path(target)
            with self.assertRaisesRegex(KnowledgeError,'linked'):
                Store(root/'link')
            with self.assertRaisesRegex(KnowledgeError,'linked'):
                Store(outside)

    def test_hardlinks_and_special_objects_still_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'file.cs';source.write_text('source')
            os.link(source,root/'hard.cs')
            with self.assertRaisesRegex(KnowledgeError,'unsafe-filesystem-object'):
                project.safe_path(root/'hard.cs')
            if hasattr(os,'mkfifo'):
                os.mkfifo(root/'pipe')
                with self.assertRaisesRegex(KnowledgeError,'unsafe-filesystem-object'):
                    project.safe_path(root/'pipe')

    def test_new_link_is_detected_on_the_next_call(self):
        with tempfile.TemporaryDirectory() as tmp,tempfile.TemporaryDirectory() as other:
            root=Path(tmp);directory=root/'dir';directory.mkdir()
            project.safe_path(directory/'new.cs');directory.rmdir()
            try:directory.symlink_to(other,target_is_directory=True)
            except OSError as e:self.skipTest('Test symlink unavailable: '+str(e))
            with self.assertRaisesRegex(KnowledgeError,'linked-path'):
                project.safe_path(directory/'new.cs')

    def test_windows_reparse_attribute_and_symbolic_links_fail_closed(self):
        with patch.object(project,'os',SimpleNamespace(name='nt')):
            for mode,attributes in ((stat.S_IFREG,0x400),(stat.S_IFDIR,0x400),(stat.S_IFLNK,0)):
                self.assertTrue(project._linked_info(SimpleNamespace(st_mode=mode,st_file_attributes=attributes)))
            self.assertFalse(project._linked_info(SimpleNamespace(st_mode=stat.S_IFREG,st_file_attributes=0)))

    def test_partition_identity_for_nested_and_ambiguous_projects(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ('Root.csproj', 'OtherRoot.csproj', 'Root.cs', 'a/A.csproj', 'a/AA.csproj',
                         'a/sub/Deep.cs', 'b/B.csproj', 'b/sub/Nested.csproj', 'b/sub/Deep.cs',
                         'b/sub/deeper/More.cs', 'sibling/File.cs'):
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text('<Project Sdk="Microsoft.NET.Sdk"/>' if name.endswith('.csproj') else 'public class Source {}')
            files = discovery_source.inventory(root)['files']
            for name, partition, ambiguous in (
                ('Root.cs', 'OtherRoot.csproj', True),
                ('a/sub/Deep.cs', 'a/A.csproj', True),
                ('b/sub/Deep.cs', 'b/sub/Nested.csproj', False),
                ('b/sub/deeper/More.cs', 'b/sub/Nested.csproj', False),
            ):
                self.assertEqual(files[name]['partition'], partition, name)
                self.assertEqual(files[name]['partition_ambiguous'], ambiguous, name)

    def reviewed_store(self,root):
        text='Synthetic basket preserves quantities.\n'
        (root/'Fixture.cs').write_text(text)
        s=initialized(root);value=addition()
        # Evidence binds the persisted bytes (write_text uses CRLF on Windows),
        # not the logical string before platform newline translation.
        value['operations'][1]['payload']['content_hash']='sha256:'+hashlib.sha256((root/'Fixture.cs').read_bytes()).hexdigest()
        s.submit(value);approve(s);return s

    def test_reviewed_context_checks_supporting_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);s=self.reviewed_store(root)
            self.assertEqual([c['id'] for c in s.context('synthetic.rule')['claims']],['synthetic.rule'])
            other=addition('synthetic.other','Independent architectural constraint.')
            source=root/'Other.cs';source.write_text('Independent evidence.\n')
            proof=other['operations'][1]['payload']
            proof.update(source='Other.cs',location='Other.cs#L1',content_hash='sha256:'+hashlib.sha256(source.read_bytes()).hexdigest())
            s.submit(other);approve(s)
            self.assertEqual({c['id'] for c in s.context('synthetic.rule synthetic.other')['claims']},{'synthetic.rule','synthetic.other'})
            (root/'Fixture.cs').write_text('Changed behavior.\n')
            result=s.context('synthetic.rule synthetic.other')
            self.assertEqual([c['id'] for c in result['claims']],['synthetic.other'])
            self.assertTrue(result['partial'])
            self.assertIn('synthetic.rule',[item['id'] for item in result['diagnostics']['filtered']])

    def test_empty_store_returns_no_claims(self):
        with tempfile.TemporaryDirectory() as tmp:
            s=initialized(Path(tmp))
            self.assertFalse(s.context('unrelated')['claims'])

    def test_discovery_context_keeps_complete_scope_and_detects_new_ambiguity(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/'App.csproj').write_text('<Project Sdk="Microsoft.NET.Sdk"/>')
            (root/'A.cs').write_text('namespace Sample; public class Target {}\n')
            s=initialized(root);discovery.scan(s,max_files=100);approve(s)
            before=s.context('Target')
            target=next(c['id'] for c in before['claims'] if 'Target' in c['statement'])
            (root/'New.cs').write_text('namespace Sample; public class Target {}\n')
            after=s.context('Target')
            self.assertNotIn(target,[c['id'] for c in after['claims']])

    def test_exact_crlf_checkout_reuses_lf_observations_but_detects_changed_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            project=root/'App.csproj';source=root/'A.cs'
            project.write_bytes(b'<Project Sdk="Microsoft.NET.Sdk"/>\n')
            source.write_bytes(b'namespace Sample;\npublic class Target {}\n')
            (root/'unrelated.json').write_bytes(b'{"value":1}\n')
            git(root,'init');git(root,'config','core.autocrlf','false')
            git(root,'config','user.name','Synthetic');git(root,'config','user.email','synthetic@example.invalid')
            git(root,'add','.');git(root,'commit','-m','fixture')
            s=initialized(root);discovery.scan(s,max_files=100);approve(s)
            before=s.context('Sample Target')
            target=next(c['id'] for c in before['claims'] if 'Target' in c['statement'])
            for path in (source,project):
                path.write_bytes(path.read_bytes().replace(b'\n',b'\r\n'))
            with patch.object(discovery_source,'extract',wraps=discovery_source.extract) as extract:
                after=s.context('Sample Target')
                self.assertNotIn('A.cs',[call.args[1] for call in extract.call_args_list])
                self.assertNotIn('App.csproj',[call.args[1] for call in extract.call_args_list])
                self.assertNotIn('unrelated.json',[call.args[1] for call in extract.call_args_list])
            self.assertIn(target,[c['id'] for c in after['claims']])
            source.write_bytes(b'namespace Sample;\r\npublic class Renamed {}\r\n')
            self.assertNotIn(target,[c['id'] for c in s.context('Sample Target')['claims']])

    def test_read_checks_shared_manual_source_once_and_rechecks_on_next_query(self):
        from knowledge.core import discovery_freshness
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);s=self.reviewed_store(root)
            other=addition('synthetic.other','Related synthetic source.')
            path=root/'Fixture.cs'
            other['operations'][1]['payload']['content_hash']='sha256:'+hashlib.sha256(path.read_bytes()).hexdigest()
            s.submit(other);approve(s)
            with patch.object(discovery_freshness,'_evidence_source',wraps=discovery_freshness._evidence_source) as read:
                result=s.context('synthetic.rule synthetic.other')
                self.assertEqual(len(result['claims']),2)
                self.assertEqual(read.call_count,1)
            path.write_text('Changed source.')
            self.assertFalse(s.context('synthetic.rule synthetic.other')['claims'])

    def test_retired_discovery_claims_are_excluded_from_context(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/'A.cs').write_text('public class Target {}\n')
            s=initialized(root);discovery.scan(s,max_files=100);approve(s)
            current=s.export()['records']['claims']
            s.submit(lifecycle.batch([lifecycle.op('retire','claims',c['id'],1) for c in current],'retire synthetic scope'))
            approve(s)
            self.assertFalse(s.context('Target')['claims'])


class RetrievalTests(unittest.TestCase):
    def test_inflected_queries_share_evidence_and_report_one_conflict(self):
        from knowledge.core.retrieval import ContextEngine
        records=legacy_addition('synthetic.alpha','Target routes.')['records']
        first=records['claims'][0]
        second=legacy_addition('synthetic.beta','Targets are archived.')['records']['claims'][0]
        proof=records['evidence'][0]
        proof['substantiates']=[first['id'],second['id']]
        proof['location']={'reference':'Fixture.cs#L1'}
        second['evidence']=[proof['id']]
        first['conflicts_with']=[second['id']]
        second['conflicts_with']=[first['id']]
        records['claims'].append(second)
        engine=ContextEngine()
        result=engine.assemble(records,'target')
        self.assertEqual(result,engine.assemble(records,'targets'))
        self.assertEqual({c['id'] for c in result['claims']},{first['id'],second['id']})
        self.assertEqual([e['id'] for e in result['evidence']],[proof['id']])
        self.assertEqual(result['evidence'][0]['location'],'Fixture.cs#L1')
        self.assertEqual(len(result['conflicts']),1)
        limited=engine.assemble(records,'target',max_items=1)
        self.assertEqual(limited['truncation'],{'candidates':2,'returned':1,'dropped':1,'reason':'max-items'})
        self.assertEqual(limited['claims'],result['claims'][:1])


if __name__=='__main__':
    unittest.main()
