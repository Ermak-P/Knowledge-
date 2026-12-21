"""Storage physical representation has no authority over logical identities."""
import sqlite3
import hashlib
from contextlib import closing
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fixtures import addition, approve, initialized
from knowledge.core import discovery_reconciliation, storage_codec, storage_repack
from knowledge.core.store import Store
from knowledge.core.util import KnowledgeError, canonical_json


class StorageRepackTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        self.store=initialized(self.root)

    def test_codec_exact_unicode_roundtrip_and_corruption(self):
        text=canonical_json({'text':'Пример ' * 900})
        packed=storage_codec.pack(text)
        self.assertIsInstance(packed,bytes)
        self.assertLess(len(packed),len(text.encode('utf-8'))//4)
        self.assertEqual(storage_codec.unpack(packed),text)
        for broken in (packed[:-2],packed[:20]+bytes([packed[20]^1])+packed[21:],packed+b'extra'):
            with self.assertRaisesRegex(KnowledgeError,'corrupt-packed-payload'):
                storage_codec.unpack(broken)
        self.assertEqual(storage_codec.unpack(b'ordinary-checkpoint'),b'ordinary-checkpoint')

    def test_new_candidates_pack_and_repack_preserves_plan_and_export(self):
        value=addition()
        cid=self.store.submit(value)['candidate']
        plan=self.store.prepare()['fingerprint']
        # Simulate legacy plain JSON on disk. New writes are already packed.
        with closing(sqlite3.connect(self.store.path)) as db,db:
            self.assertEqual(db.execute('SELECT typeof(payload) FROM queue WHERE id=?',(cid,)).fetchone(),('blob',))
            db.execute('UPDATE queue SET payload=? WHERE id=?',(canonical_json(value),cid))
        before=self.store.export()
        preview=storage_repack.preview(self.root,vacuum=True)
        self.assertGreater(preview['preview']['saved_payload_bytes'],0)
        result=storage_repack.apply(self.root,preview['preview'],preview['fingerprint'])
        self.assertGreater(result['rows_repacked'],0)
        self.assertEqual(self.store.export(),before)
        self.assertEqual(self.store.prepare()['fingerprint'],plan)
        self.assertTrue(self.store.apply(plan,plan)['ok'])
        self.assertTrue(self.store.acknowledge(plan)['ok'])
        self.assertTrue(self.store.validate()['ok'])
        self.assertEqual(storage_repack.preview(self.root)['preview']['saved_payload_bytes'],0)

    def test_shared_dictionary_preserves_exact_source_binding_and_checksums(self):
        source={'kind':'primary-commit','identity':'a'*64,'revision':'b'*40}
        item=addition()
        item['source']=source
        item['operations'][-1]['payload']['statement']='specific unique facts '+''.join(hashlib.sha256(str(i).encode()).hexdigest() for i in range(80))
        text=canonical_json(item)
        successor=canonical_json({**item,'source':{**source,'identity':'c'*64,'revision':'d'*40}})
        dictionary=storage_codec.template(text)
        self.assertEqual(dictionary,storage_codec.template(successor))
        packed=storage_codec.shared_pack(successor,dictionary)
        self.assertTrue(packed.startswith(storage_codec.SHARED_MAGIC))
        self.assertEqual(storage_codec.shared_unpack(packed,lambda _:dictionary),successor)
        self.assertLess(len(packed),len(storage_codec.pack(successor)))
        with self.assertRaisesRegex(KnowledgeError,'corrupt-candidate-template'):
            storage_codec.shared_unpack(packed,lambda _:b'wrong')
        with self.assertRaisesRegex(KnowledgeError,'corrupt-packed-payload'):
            storage_codec.shared_unpack(packed[:-1],lambda _:dictionary)

    def test_stale_preview_refuses_without_mutation(self):
        cid=self.store.submit(addition())['candidate']
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute('UPDATE queue SET payload=? WHERE id=?',(canonical_json(addition()),cid))
        preview=storage_repack.preview(self.root)
        other=addition('synthetic.other','Different statement.')
        new=self.store.submit(other)['candidate']
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute('UPDATE queue SET payload=? WHERE id=?',(canonical_json(other),new))
        before=self.store.export()
        with self.assertRaisesRegex(KnowledgeError,'stale-storage-repack-preview'):
            storage_repack.apply(self.root,preview['preview'],preview['fingerprint'])
        self.assertEqual(self.store.export(),before)

    def test_context_ignores_pending_payload_but_full_validation_and_mutation_fail(self):
        self.store.submit(addition())
        approve(self.store)
        pending=self.store.submit(addition('pending','Pending candidate.'))['candidate']
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute("UPDATE queue SET payload='{}' WHERE id=?",(pending,))
        self.assertEqual(self.store.lookup('claims','synthetic.rule')['result'],'found')
        self.assertFalse(self.store.context('Pending candidate')['claims'])
        with self.assertRaises(KnowledgeError):self.store.validate()
        with self.assertRaises(KnowledgeError):self.store.prepare()
        # Canonical corruption, unlike unrelated pending data, remains fatal.
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute("UPDATE queue SET payload='{}' WHERE status='imported'")
        with self.assertRaises(KnowledgeError):self.store.context('synthetic.rule')

    def test_canonical_scope_never_reads_pending_history_or_prepared_payloads(self):
        self.store.submit(addition())
        self.store.prepare()
        with patch.object(discovery_reconciliation,'validate_capture_receipts',side_effect=AssertionError('full audit')):
            self.assertFalse(self.store.context('synthetic.rule')['claims'])
            self.assertEqual(self.store.lookup('claims','synthetic.rule')['result'],'no-match')
            with self.assertRaisesRegex(AssertionError,'full audit'):self.store.validate()


if __name__=='__main__':
    unittest.main()
