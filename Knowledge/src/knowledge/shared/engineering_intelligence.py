"""Validation of reviewed vocabulary and runtime observations."""
from datetime import datetime
import math
import re
from . import engineering_records as er
from .util import digest, require, KnowledgeError

def timestamp(value):
    if not isinstance(value,str) or len(value)>64:return None
    try:
        t=datetime.fromisoformat(value.replace('Z','+00:00'))
        return t if t.tzinfo else None
    except ValueError:return None

def user_source(source):
    return isinstance(source,dict) and set(source)=={'kind','reference'} and source['kind']=='user' and er.string(source['reference'])

def targets(value):
    require(isinstance(value,list) and len(value)<=16,'invalid-engineering-targets')
    for x in value:
        er.endpoint(x);require(x['kind'] in ('claim','confluence','symbol','source','test','decision'),'invalid-engineering-target')
    require(len({digest(x) for x in value})==len(value),'duplicate-engineering-target')

def validate(kind,data):
    if kind=='term':
        require(set(data)=={'canonical','aliases','definition','source','targets','status'} and er.string(data['canonical'],256)
                and er.strings(data['aliases'],32,256) and data['aliases'] and er.string(data['definition'],2048)
                and data['status'] in ('proposed','active','retired'),'invalid-domain-term')
        forms=[norm(x) for x in [data['canonical'],*data['aliases']]]
        require(all(forms) and len(set(forms))==len(forms),'duplicate-domain-alias')
        if not user_source(data['source']):
            er.endpoint(data['source']);require(data['source']['kind'] in ('claim','confluence','source'),'invalid-domain-source')
        targets(data['targets'])
    elif kind=='runtime':
        require(set(data)=={'revision','environment','window_start','window_end','source_system','query_reference','artifact_hash','measurements','targets'}
                and er.revision(data['revision']) and er.string(data['environment'],128)
                and er.string(data['source_system'],128) and er.string(data['query_reference'],512)
                and er.hash64(data['artifact_hash']),'invalid-runtime-observation')
        start=timestamp(data['window_start']);end=timestamp(data['window_end'])
        require(start and end and start<end,'invalid-runtime-window')
        require(isinstance(data['measurements'],list) and 0<len(data['measurements'])<=100,'invalid-runtime-measurements')
        for m in data['measurements']:
            require(isinstance(m,dict) and set(m)=={'metric','aggregation','value','unit','sample_count'}
                    and er.string(m['metric'],128) and m['aggregation'] in ('count','sum','mean','min','max','p50','p90','p95','p99','rate','instant')
                    and type(m['value']) in (int,float) and abs(m['value'])<=1e100 and math.isfinite(m['value'])
                    and er.string(m['unit'],64) and (m['sample_count'] is None or type(m['sample_count']) is int and 0<=m['sample_count']<=10**12),
                    'invalid-runtime-metric')
        targets(data['targets'])
    else:raise KnowledgeError('invalid-engineering-kind')

def norm(value):return ' '.join(re.findall(r'\w+',value.casefold(),re.UNICODE))
