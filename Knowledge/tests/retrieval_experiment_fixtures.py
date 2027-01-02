"""Fixed invented .NET cases with independent evidence labels.

All cases are visible development fixtures; they are not a sealed holdout.
No source, documentation or naming copied from private projects.
"""
from knowledge.shared.record_schema import empty, validate_records
from knowledge.shared.util import digest
from retrieval_quality import record_ref, validate_dataset
from server_fixtures import record_addition
from retrieval_experiments import Corpus


def fixture():
    projects={}; catalog={}; cases=[]; corpora={}
    for project,variant in (('SyntheticOrbit','Orbit'),('SyntheticHarbor','Harbor')):
        commit=digest([project,'experiment-v2'])[:40]
        scope=dict(commit=commit,source_identity=digest([project,commit]),target='net10.0',configuration='Debug')
        projects[project]=scope
        records=empty()
        def add(key,statement,*,description=None):
            identifier=project+'.'+key
            new=record_addition(identifier,statement)['records']
            proof=new['evidence'][0]
            proof.update(source='Fixture/'+key.replace('.','_')+'.cs',
                         location='Fixture/'+key.replace('.','_')+'.cs#L1')
            if description is not None:
                proof['description']=description
            for group in records:records[group].extend(new[group])
            for kind,item,authority in (
                ('claim',new['claims'][0],'confirmed-claim'),
                ('evidence',proof,'active-evidence')):
                catalog[identifier+'.'+kind]=record_ref(project,commit,kind,authority,item)
            return identifier
        def case(key,question,labels=(),*,category='exact',items=10,byte_limit=16000,paths=()):
            request={'max_items':items,'max_bytes':byte_limit,'include_unconfirmed':True}
            if paths:request['source_paths']=list(paths)
            cases.append(dict(case_id=project+'-'+key,family=key,split='dev',project=project,
                              commit=commit,target=scope['target'],configuration=scope['configuration'],
                              question=question,category=category,action='context',request=request,
                              expected_fact_ids=list(labels),
                              required_evidence_groups=[[i+'.evidence'] for i in labels],
                              useful_evidence=[i+'.claim' for i in labels],expected_answerability=bool(labels)))
        # R04: spaced identifiers, acronyms, underscores, digits and Cyrillic.
        for key,statement,question in (
            ('timer',variant+'ArchiveRenewalTimer','Archive Renewal Timer'),
            ('service','I'+variant+'ParcelRouteService','Parcel Route Service'),
            ('nunit','TestCase8137_ValidateParcel','TestCase8137 ValidateParcel'),
            ('tags',variant+'CarrierTagList','Carrier Tag List'),
            ('xml',variant+'XMLReaderFactory','XML Reader Factory'),
            ('cyrillic','ОбъёмПартии','Объём Партии'),
            ('version',variant+'QueueWorkerV2','Queue Worker V2'),
            ('qualified','Synthetic.'+variant+'.ParcelStore<T>.ReadAsync','Parcel Store Read Async'),
        ):
            identifier=add(key,statement)
            case(key+'-split',question,[identifier],items=3)
            case(key+'-exact',statement,[identifier],items=1)
        overloaded=add('overload-a','Synthetic.'+variant+'.ParcelStore.ReadAsync(InvoiceKey)')
        add('overload-b','Synthetic.'+variant+'.ParcelStore.ReadAsync(ParcelKey)')
        case('overload','Synthetic.'+variant+'.ParcelStore.ReadAsync InvoiceKey',[overloaded],items=1)
        # Match the exact path even when query and claim text have no common word.
        path=add('path','Authoritative path-specific rule')
        case('path','inspect component behavior',[path],items=1,paths=['Fixture/path.cs'])
        # R05: one rare term vs multiple common terms; TF and length differ.
        rare=add('rare','cobalt ledger')
        for n in range(10):
            add('noise'+str(n),'dispatch queue worker service '+('queue '* (n%4)).strip())
        case('idf','dispatch queue worker cobalt',[rare],category='business',items=1)
        # Mirror IDs across projects so ties do not always favor the gold.
        short_key,long_key=('a-compact','z-long') if variant=='Orbit' else ('z-compact','a-long')
        short=add(short_key,'amber routing')
        add(long_key,'amber '+('unrelated filler words '*55).strip())
        case('length','amber',[short],category='business',items=1)
        repeated_key,single_key=('z-repetition','a-single') if variant=='Orbit' else ('a-repetition','z-single')
        repeated=add(repeated_key,'violet violet violet')
        add(single_key,'violet one two three')
        case('frequency','violet',[repeated],category='business',items=1)
        # R08: high-ranked expensive decoy and two independent smaller proofs.
        first=add('proof-a','manifest invoice')
        second=add('proof-b','manifest routing')
        add('a-expensive','manifest invoice routing approval',description='irrelevant detail '*90)
        case('pack','manifest invoice routing approval',[first,second],
             category='multi-source',items=3,byte_limit=3000)
        case('pack-impossible','manifest invoice routing',[first,second],
             category='multi-source',items=1,byte_limit=3000)
        # Explicit identifier with a large proof and inexpensive partials.
        exact=add('costly-exact','ParcelArchiveRenewalTimer',description='independent precise evidence '*65)
        add('costly-decoy-a','ParcelArchiveTimer')
        add('costly-decoy-b','RenewalTimer policy')
        case('protected-pack','ParcelArchiveRenewalTimer parcel archive renewal',
             [exact],items=3,byte_limit=3200)
        # Multiple explicit IDs can independently anchor a multi-source result.
        combined_a=add('checkpoint','ArchiveCheckpointWriter')
        combined_b=add('receipt','ArchiveReceiptReader')
        case('explicit-multi','ArchiveCheckpointWriter ArchiveReceiptReader',
             [combined_a,combined_b],category='multi-source',items=3)
        case('explicit-partial','ArchiveCheckpointWriter MissingCheckpointWriter',
             [combined_a],items=2)
        supporting=add('authorization','manifest checkpoint authorization')
        case('anchored-context','ArchiveCheckpointWriter manifest checkpoint authorization',
             [combined_a,supporting],category='multi-source',items=5)
        case('negative','unresolvableZygomaticSentinel',[],category='negative')
        case('negative-near','NonexistentArchiveTimer',[],category='negative')
        case('negative-qualified','Synthetic.MissingNamespace.ParcelStore.ReadAsync',[],category='negative')
        case('negative-underscore','TestCase9999_ValidateParcel',[],category='negative')
        case('negative-mixed','MissingReceiptReader archive receipt',[],category='negative')
        case('negative-ordinary','zymurgy uncharted abstruseness',[],category='negative')
        validate_records(records)
        corpora[project]=Corpus(project,scope,records,[r['id'] for r in records['claims']])
    dataset=validate_dataset(dict(version=1,synthetic=True,projects=projects,catalog=catalog,cases=cases))
    return dataset,corpora
