"""Fresh database bootstrap is explicit, authorized and never an upgrade."""
import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from importlib.resources import files
from unittest.mock import Mock
from knowledge.shared.util import canonical_json, KnowledgeError
from knowledge.server.http import dispatch
from knowledge.server.mssql import SqlServer

INIT_TOKEN = 'synthetic-bootstrap-token-0123456789'
INIT_BODY = canonical_json({'project':'test','action':'initialize','request':{}}).encode()


class BootstrapContract(unittest.TestCase):
    def test_only_operator_token_can_initialize(self):
        storage=Mock()
        storage.SCHEMA_VERSION=8
        for token in ('wrong',INIT_TOKEN):
            with self.assertRaisesRegex(KnowledgeError,'forbidden'):
                dispatch(storage,'Bearer '+token,INIT_BODY,None if token==INIT_TOKEN else INIT_TOKEN)
        storage.initialize.assert_not_called()
        result=dispatch(storage,'Bearer '+INIT_TOKEN,INIT_BODY,INIT_TOKEN)
        self.assertEqual(result,{'ok':True,'schema':8,'state':'initialized'})
        storage.initialize.assert_called_once_with()
        storage.execute.assert_not_called()

    def test_schema_is_direct_and_does_not_create_database(self):
        ddl=files('knowledge.server').joinpath('schema.sql').read_text().upper()
        for forbidden in ('CREATE DATABASE','ALTER TABLE','DROP TABLE','LEGACY_ROWS','MIGRATION_BINDINGS'):
            self.assertNotIn(forbidden,ddl)
        self.assertIn('CREATE TABLE KN.TEST_CASES',ddl)


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL_INIT'),'requires disposable empty SQL Server database')
class BootstrapSql(unittest.TestCase):
    def test_empty_database_concurrent_bootstrap_and_no_upgrade(self):
        dsn=os.environ['KNOWLEDGE_TEST_MSSQL_INIT']
        db=SqlServer(dsn)
        with self.assertRaisesRegex(KnowledgeError,'knowledge-schema-not-initialized'):
            db.check_schema()
        with ThreadPoolExecutor(max_workers=4) as pool:
            result=list(pool.map(lambda _:dispatch(SqlServer(dsn),'Bearer '+INIT_TOKEN,INIT_BODY,INIT_TOKEN),range(4)))
        self.assertTrue(all(r['schema']==8 for r in result))
        token=db.provision('init-org','init-project','init-admin','admin')
        self.assertEqual(db.execute(token,'init-project','status',{})['records'],0)
        dispatch(db,'Bearer '+INIT_TOKEN,INIT_BODY,INIT_TOKEN)
        with db.transaction() as c:
            self.assertEqual(c.execute("SELECT COUNT(*) FROM sys.tables WHERE schema_id=SCHEMA_ID('kn')").fetchone()[0],46)
            self.assertEqual(c.execute("SELECT COUNT(*) FROM sys.views WHERE schema_id=SCHEMA_ID('kn')").fetchone()[0],3)
            c.execute('UPDATE kn.schema_version SET version=7')
        with self.assertRaisesRegex(KnowledgeError,'unsupported-server-schema'):
            SqlServer(dsn).initialize()
        with self.assertRaisesRegex(KnowledgeError,'unsupported-server-schema'):
            SqlServer(dsn).execute(token,'init-project','status',{})
        with db.transaction() as c:
            self.assertEqual(c.execute('SELECT version FROM kn.schema_version').fetchone()[0],7)
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.projects').fetchone()[0],1)
