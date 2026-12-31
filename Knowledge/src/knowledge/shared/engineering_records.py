"""Pure schema for the engineering registry."""
from datetime import date
import re
from pathlib import PurePosixPath
from . import confluence
from .util import require,KnowledgeError
KINDS=('decision','trace','run','term','runtime')
ID=re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z')
HASH=re.compile(r'[0-9a-f]{64}\Z')
GIT=re.compile(r'[0-9a-f]{40}|[0-9a-f]{64}')
SYMBOL=re.compile(r'sym\.[0-9a-f]{64}\Z')
RELATIONS={
 'implements': ({'symbol','source'},{'claim','confluence'}),
 'verified_by': ({'claim','confluence','symbol','source','test'},{'test','test_result'}),
 'documented_by': ({'claim','symbol','source','test','decision'},{'confluence'}),
 'supersedes': ({'confluence','claim','decision'},{'confluence','claim','decision'}),
 'contradicts': ({'symbol','source','test_result','claim'},{'claim','confluence','decision'}),
 'constrained_by': ({'claim','symbol','source','test'},{'decision','claim','confluence'}),
}

def ident(value):return isinstance(value,str) and ID.fullmatch(value) is not None

def hash64(value):return isinstance(value,str) and HASH.fullmatch(value) is not None

def revision(value):return isinstance(value,str) and GIT.fullmatch(value) is not None

def integer(value):return type(value) is int and value>0

def path_valid(value):
    return isinstance(value,str) and 0<len(value)<=512 and not any(c in value for c in '\\:\x00') and all(p not in ('','.','..') for p in value.split('/')) and not PurePosixPath(value).is_absolute()

def string(value,maxlen=4096):
    return isinstance(value,str) and 0<len(value.strip())<=maxlen and len(value)<=maxlen and not any(ord(c)<32 and c not in '\n\r\t' for c in value)

def strings(value,limit=32,size=1024):return isinstance(value,list) and len(value)<=limit and all(string(v,size) for v in value)

def scope_shape(row):
    return row.get('configuration') in ('Debug','Release') and isinstance(row.get('target'),str) and re.fullmatch(r'net(?:8|9|10)\.0',row['target']) and path_valid(row.get('solution'))

def endpoint(row):
    require(isinstance(row,dict),'invalid-trace-endpoint')
    kind=row.get('kind')
    if kind=='confluence':
        require(set(row)=={'kind','identity','revision','snapshot','quote'} and string(row['quote'],8192),'invalid-trace-confluence')
        confluence.binding_shape({k:v for k,v in row.items() if k!='quote'})
    elif kind=='claim' or kind=='decision':
        require(set(row)=={'kind','id','revision'} and ident(row['id']) and integer(row['revision']),'invalid-trace-record')
    elif kind in ('symbol','test'):
        require(set(row)=={'kind','id','revision','solution','configuration','target'} and isinstance(row['id'],str) and SYMBOL.fullmatch(row['id']) and revision(row['revision']) and scope_shape(row),'invalid-trace-symbol')
    elif kind=='source':
        require(set(row)=={'kind','path','revision','content_hash','line','quote'} and path_valid(row['path']) and revision(row['revision'])
                and isinstance(row['content_hash'],str) and row['content_hash'].startswith('sha256:') and hash64(row['content_hash'][7:]) and integer(row['line']) and string(row['quote'],4096),'invalid-trace-source')
    elif kind=='test_result':
        require(set(row)=={'kind','run','case'} and hash64(row['run']) and hash64(row['case']),'invalid-trace-test-result')
    else:raise KnowledgeError('invalid-trace-endpoint')
    return row

def validate_data(kind,row):
    require(isinstance(row,dict),'invalid-engineering-data')
    if kind=='decision':
        fields={'decision','reason','scope','constraints','alternatives','source','status','review_when','review_due','superseded_by'}
        require(set(row)==fields and all(string(row[k]) for k in ('decision','reason','review_when'))
                and strings(row['scope']) and row['scope'] and strings(row['constraints']) and strings(row['alternatives'])
                and row['status'] in ('proposed','active','retired','superseded'),'invalid-decision')
        require((row['status']=='superseded' and ident(row['superseded_by'])) or (row['status']!='superseded' and row['superseded_by'] is None),'invalid-decision-successor')
        if row['review_due'] is not None:
            require(isinstance(row['review_due'],str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}',row['review_due']) is not None,'invalid-decision-review-date')
            try:date.fromisoformat(row['review_due'])
            except ValueError as exc:raise KnowledgeError('invalid-decision-review-date') from exc
        source=row['source']
        if isinstance(source,dict) and source.get('kind')=='user':
            require(set(source)=={'kind','reference'} and string(source['reference']),'invalid-decision-user-source')
        else:
            endpoint(source);require(source['kind'] in ('confluence','source','claim'),'invalid-decision-source')
    elif kind=='trace':
        require(set(row) in ({'from','to','relation','reason','status'},{'from','to','relation','reason','status','test_mapping'}) and row['relation'] in RELATIONS and string(row['reason']) and row['status'] in ('active','retired'),'invalid-trace-link')
        left,right=endpoint(row['from']),endpoint(row['to']);roles=RELATIONS[row['relation']]
        require(left['kind'] in roles[0] and right['kind'] in roles[1] and left!=right,'invalid-trace-relation-endpoints')
        if row['relation']=='supersedes':require(left['kind']==right['kind'],'invalid-trace-supersession')
        if 'test_mapping' in row:
            review=row['test_mapping']
            require(row['relation']=='verified_by' and left['kind']=='test' and right['kind']=='test_result'
                    and isinstance(review,dict) and set(review)=={'author','reason'} and string(review['author'],256)
                    and string(review['reason']),'invalid-trace-test-mapping-review')
    elif kind in ('term','runtime'):
        from .engineering_intelligence import validate
        validate(kind,row)
    elif kind=='run':
        require(set(row)=={'artifact_hash','revision','solution','configuration','target','reported_at','cases','authority'}
                and hash64(row['artifact_hash']) and revision(row['revision']) and scope_shape(row)
                and isinstance(row['reported_at'],(str,type(None))) and (row['reported_at'] is None or string(row['reported_at'],128))
                and row['authority']=='operator-provided-nunit-xml' and isinstance(row['cases'],list) and 0<len(row['cases'])<=10000,'invalid-test-run')
        ids=set()
        for case in row['cases']:
            require(isinstance(case,dict) and set(case)=={'id','fullname','method','result','duration_ms'} and hash64(case['id']) and case['id'] not in ids
                    and string(case['fullname'],2048) and (case['method'] is None or string(case['method'],1024)) and case['result'] in ('Passed','Failed','Skipped','Inconclusive')
                    and (case['duration_ms'] is None or type(case['duration_ms']) is int and 0<=case['duration_ms']<=86400000),'invalid-test-case')
            ids.add(case['id'])
    else:raise KnowledgeError('invalid-engineering-kind')
