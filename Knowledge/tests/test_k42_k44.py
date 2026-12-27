"""K42–K44: bounded snapshots, archive, semantic modes and controlled evaluation."""
from contextlib import closing
import hashlib
import json
import os
import sqlite3
import unittest
from unittest.mock import patch

from fixtures import git
from knowledge.adapters.dsh.native_read import dispatch
from knowledge.core import (engineering_records as er, semantic_index as sem, semantic_evaluated as ev,
                            semantic_inputs, knowledge_evaluation as ke, physical_snapshot as ps,
                            read_snapshot, status_summary)
from knowledge.core.util import KnowledgeError
import test_k17_k21 as prior


class K42K44(unittest.TestCase):
    setUp=prior.EngineeringFixture.setUp
    commit=prior.EngineeringFixture.commit
    symbol_id=staticmethod(prior.EngineeringFixture.symbol_id)
    analyzer_result=prior.EngineeringFixture.analyzer_result
    build=prior.EngineeringFixture.build
    decision=prior.EngineeringFixture.decision
    record_decision=prior.EngineeringFixture.record_decision

    def test_open_handle_and_path_identity_agree(self):
        from knowledge.core.file_identity import path_stamp,handle_stamp
        path=self.root/'Core/Source.cs'
        clone=self.root/'Core/Clone.cs';clone.write_bytes(path.read_bytes())
        with path.open('rb') as f:
            self.assertEqual(handle_stamp(f.fileno()),path_stamp(path))
            self.assertNotEqual(handle_stamp(f.fileno())[:2],path_stamp(clone)[:2])

    def test_exact_stream_hash_and_same_size_replacement(self):
        with patch.object(ps,'MIN_STREAM_BYTES',0),read_snapshot.ReadSnapshot(durable=True).activate():
            with self.store.canonical_connection() as db:
                self.assertTrue(db._physical_streamed)
                self.assertEqual(read_snapshot.identity(self.store,db)[2],hashlib.sha256(db.serialize()).digest())
            first=json.loads(dispatch(self.root,{'tool':'knowledge_context','arguments':{'task':'Core Work'}}))
            self.assertTrue(first['ok'])
            old=self.store.path.stat()
            replacement=self.store.path.with_name('replacement.sqlite3')
            replacement.write_bytes(self.store.path.read_bytes())
            with closing(sqlite3.connect(replacement)) as db,db:
                db.execute("UPDATE queue SET binding=? WHERE status='imported'",('0'*64,))
            self.assertEqual(replacement.stat().st_size,old.st_size)
            os.utime(replacement,ns=(old.st_atime_ns,old.st_mtime_ns));os.replace(replacement,self.store.path)
            second=json.loads(dispatch(self.root,{'tool':'knowledge_context','arguments':{'task':'Core Work'}}))
            self.assertFalse(second['ok'],second)

    def test_streamed_file_replacement_during_transaction_fails_closed(self):
        with patch.object(ps,'MIN_STREAM_BYTES',0), read_snapshot.ReadSnapshot(durable=True).activate():
            with self.assertRaisesRegex(KnowledgeError,'database-changed-during-read'):
                with self.store.canonical_connection() as db:
                    # Normal SQL commits are locked by the read transaction;
                    # external file replacement is a different boundary.
                    fake=ps.capture(self.store.path)
                    with patch.object(ps,'capture',return_value=(*fake[:2],fake[2]+1,*fake[3:])):
                        # Exercise the streaming check directly as well.
                        read_snapshot.identity(self.store,db)

    def test_archive_reserve_and_exact_history(self):
        with patch.object(er,'MAX_ROWS',3):
            self.record_decision('one');self.record_decision('two')
            with self.assertRaisesRegex(KnowledgeError,'engineering-record-budget'):self.record_decision('three')
            data=self.decision();data['status']='retired'
            self.record_decision('one',1,data)
            history=er.decisions(self.store,'one',status='all',history=True)['decisions']
            self.assertEqual(history[0]['revision'],2)
            self.assertEqual(len(history[0]['history']),2)
            status=status_summary.inspect(self.root)['engineering']
            self.assertEqual(status['capacity']['live']['rows'],2)
            self.assertEqual(status['capacity']['archive']['rows'],1)
            self.assertEqual(status['capacity']['warning'],'live-reserve-reached')
            self.assertTrue(self.store.validate()['ok'])
            with self.store.observation_connection() as db:self.assertFalse(any(r['id']=='one' for r in er.decision_rules(db)))
        # Archive old immutable test observations without losing historical
        # IDs, test outcomes, or changing the public logical export.
        run={'artifact_hash':'a'*64,'revision':git(self.root,'rev-parse','HEAD'),'solution':'Demo.slnx','configuration':'Debug','target':'net10.0',
             'reported_at':None,'cases':[{'id':'b'*64,'fullname':'Synthetic.Test','method':None,'result':'Failed','duration_ms':1}],
             'authority':'operator-provided-nunit-xml'}
        with self.store.connection(True) as db:er.save(db,'run','run-a',0,run)
        before=self.store.export()
        r=er.archive(self.store,{'observations_before':'2999-01-01'})
        self.assertTrue(r['history_preserved']);self.assertEqual(r['archived_rows'],1)
        self.assertEqual(self.store.export(),before)
        self.assertEqual(status_summary.inspect(self.root)['engineering']['test_observations'],1)
        self.assertTrue(self.store.validate()['ok'])
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute("UPDATE metadata SET value='{}' WHERE key LIKE 'engineering-archive-v1:decision:%'")
        with self.assertRaises(KnowledgeError):
            with self.store.observation_connection() as db:er.decision_rules(db)

    def test_full_archive_terminal_reserve_fallback(self):
        with patch.object(er,'MAX_ROWS',4),patch.object(er,'MAX_ARCHIVE_ROWS',0):
            for i in range(3):self.record_decision('decision-'+str(i))
            data=self.decision();data['status']='retired'
            self.record_decision('decision-0',1,data)
            self.assertEqual(er.decisions(self.store,'decision-0',status='all')['decisions'][0]['revision'],2)

    def test_declared_target_is_independent_of_forced_tfm(self):
        path='Core/Core.csproj';props={'MSBuildProjectFullPath':str(self.root/path),'TargetFrameworks':'net8.0;net10.0'}
        def evaluated(root,p,configuration,target,timeout):
            if target is None:return {'Properties':props,'Items':{}}
            return {'Properties':{**props,'TargetFramework':target,'AssemblyName':'Core'},'Items':{'Compile':[{'FullPath':str(self.root/'Core/Source.cs')}]}}
        with patch.object(ev,'eval_project',side_effect=evaluated) as call:
            with self.assertRaisesRegex(KnowledgeError,'semantic-target-not-declared'):
                ev.model(self.root,path,'Debug','net9.0',10,{path,'Core/Source.cs'},lambda _: {})
            self.assertEqual(call.call_count,1)
            model,_=ev.model(self.root,path,'Debug','net10.0',10,{path,'Core/Source.cs'},lambda paths:{p:{'path':p,'text':(self.root/p).read_text()} for p in paths})
            self.assertEqual(model['target'],'net10.0')
            self.assertEqual([c.args[3] for c in call.call_args_list],[None,None,'net10.0'])

    def test_modes_and_verified_cache(self):
        # Publish the identical synthetic compiler output in both modes; this
        # checks mode preservation/selection independent of MSBuild availability.
        self.build()
        with self.store.canonical_connection() as db:snap=sem.scope(self.store,db)
        prepared=semantic_inputs.prepare(self.root,snap,None,'Debug','net10.0')
        prepared['evaluated']=True
        # Use the exact valid graph from the pilot; only its explicit mode changes.
        graphs,_=sem.read_graph(self.store,snap,'Debug','net10.0',prepared['solution'])
        meta,nodes,edges=graphs[0]
        result={'projects':meta['projects'],'symbols':nodes,'edges':edges,'di':meta['di'],'compiler':meta['compiler'],
                'gaps':[],'unindexed_calls':meta['unindexed_calls']}
        sem.publish(self.store,snap,prepared,result,meta['proofs'])
        self.build()
        with closing(sqlite3.connect(sem.index_path(self.store))) as db:
            self.assertEqual({json.loads(x[0])['evaluated'] for x in db.execute('SELECT payload FROM semantic_snapshots')},{True,False})
        with read_snapshot.ReadSnapshot(durable=True).activate():
            with patch.object(sem,'verified_graphs',wraps=sem.verified_graphs) as verify:
                first=sem.query(self.store,'Work');second=sem.query(self.store,'Checks')
                self.assertTrue(first['evaluated']);self.assertEqual(first['graph_selection'],'evaluated-preferred')
                self.assertTrue(second['symbols']);self.assertEqual(verify.call_count,1)
                with closing(sqlite3.connect(sem.index_path(self.store))) as db,db:
                    db.execute("UPDATE semantic_symbols SET payload=json_set(payload,'$.name','Corrupted') WHERE rowid=(SELECT max(rowid) FROM semantic_symbols)")
                self.assertFalse(sem.query(self.store,'Work')['symbols'])
                self.assertEqual(verify.call_count,2)

    def test_empty_case_and_balanced_experiments(self):
        request={'cases':[{'id':'absent','task':'NoSuchSyntheticFeatureK44','expected':[],'expect_empty':True}],'repeats':2}
        report=ke.measure(self.store,request)
        self.assertEqual(report['metrics']['empty_cases'],1)
        self.assertEqual(report['metrics']['recall_at_5'],None)
        self.assertTrue(report['gates']['empty_answers_correct'],report)
        revision=git(self.root,'rev-parse','HEAD')
        records=[]
        for model in ('Qwen','DeepSeek'):
            for i,profile in enumerate(ke.EXPERIMENT_PROFILES):
                records.append({'id':'absent','model':model,'revision':revision,'settings_hash':'a'*64,'input_tree_hash':'b'*64,
                    'repeat':0,'profile':profile,'session_id':model+'-'+str(i),'success':i!=1 or model=='DeepSeek',
                    'red':'not-applicable','green':'not-applicable','usage_complete':True,'input_tokens':100-i*10,'output_tokens':20,
                    'elapsed_ms':100,'incorrect_inferences':0,'knowledge_calls':i,'retries':0,'first_model_ms':1,'first_knowledge_ms':None if not i else 3,
                    'first_text_ms':4,'git_ms':None,'stopping_ms':80})
        report=ke.experiment(records,{'absent'},revision)
        self.assertEqual(len(report['groups']),2)
        q=next(x for x in report['groups'] if x['model']=='Qwen')
        self.assertFalse(q['profiles']['full']['quality_preserved'])
        self.assertTrue(q['profiles']['role-delta']['quality_preserved'])
        self.assertFalse(ke.experiment(records[:-1],{'absent'},revision)['all_groups_complete'])
        records[0]['red']='verified'
        self.assertFalse(ke.experiment(records,{'absent'},revision)['groups'][1]['profiles']['role-delta']['quality_preserved'])
        records[0]['knowledge_calls']=1
        with self.assertRaisesRegex(KnowledgeError,'disabled-experiment-used-knowledge'):
            ke.experiment(records,{'absent'},revision)



if __name__=='__main__':unittest.main()
