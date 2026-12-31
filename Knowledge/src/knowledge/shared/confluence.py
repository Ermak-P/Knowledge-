"""Pure validation of client-provided Confluence evidence."""
from datetime import datetime
import hashlib
import re
from urllib.parse import urlsplit,urlunsplit,parse_qsl,urlencode
from .util import require,KnowledgeError,digest
ROLES=('requirement','architecture','rationale','integration-contract','configuration','deployment','testing','limitation','historical','proposed','implementation')

def is_binding(source):return isinstance(source,dict) and source.get('kind')=='confluence'

def timestamp(value):
    require(isinstance(value,str),'invalid-confluence-timestamp')
    try:
        parsed=datetime.fromisoformat(value.replace('Z','+00:00'));require(parsed.tzinfo is not None,'confluence-timestamp-timezone-required')
        return parsed.isoformat()
    except ValueError as error:raise KnowledgeError('invalid-confluence-timestamp') from error

def url(value):
    require(isinstance(value,str) and len(value)<=4096 and not any(ord(c)<32 for c in value),'invalid-confluence-url')
    try:
        parsed=urlsplit(value);port=parsed.port
        require(parsed.scheme in ('https','http') and parsed.hostname and parsed.username is None and parsed.password is None,'invalid-confluence-url')
        query=parse_qsl(parsed.query,keep_blank_values=True)
        require(all(k in ('pageId','spaceKey','title') for k,_ in query),'confluence-url-query-not-permitted')
        host=parsed.hostname.lower();host=('['+host+']') if ':' in host else host
        if port is not None and port!=(443 if parsed.scheme=='https' else 80):host+=':'+str(port)
        return urlunsplit((parsed.scheme,host,parsed.path or '/',urlencode(query),''))
    except ValueError as error:raise KnowledgeError('invalid-confluence-url') from error

def instance_id(value):
    require(isinstance(value,str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}',value),'invalid-confluence-instance')
    return url(value).rstrip('/') if value.startswith(('https://','http://')) else value

def page_id(value):
    require(isinstance(value,str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,127}',value),'invalid-confluence-page-id')
    return value

def identity(instance,page):return digest(['confluence-source-v1',instance_id(instance),page_id(page)])

def normalize(content):
    require(isinstance(content,str),'invalid-confluence-content')
    content=content.removeprefix('\ufeff').replace('\r\n','\n').replace('\r','\n')
    try:raw=content.encode('utf-8')
    except UnicodeError as error:raise KnowledgeError('invalid-confluence-content') from error
    require(len(raw)<=16*1024*1024 and '\x00' not in content,'confluence-content-limit-or-binary')
    return content,'sha256:'+hashlib.sha256(raw).hexdigest()

def binding_shape(source):
    require(isinstance(source,dict) and set(source) in ({'kind','identity','revision','snapshot'},{'kind','identity','revision','snapshot','deletion'},{'kind','identity','revision','snapshot','revalidation'}) and source['kind']=='confluence',
            'invalid-confluence-binding',{'expected_kind':'confluence','required':['identity','revision','snapshot']})
    require(all(isinstance(source[k],str) and re.fullmatch('[a-f0-9]{64}',source[k]) for k in ('identity','snapshot')),
            'invalid-confluence-binding-identity',{'expected_kind':'confluence'})
    require(type(source['revision']) is int and source['revision']>0,'invalid-confluence-page-version',{'identity':source['identity']})
    if 'deletion' in source:require(isinstance(source['deletion'],str) and re.fullmatch('[a-f0-9]{64}',source['deletion']),'invalid-confluence-deletion-binding')
    if 'revalidation' in source:require(isinstance(source['revalidation'],str) and re.fullmatch('[a-f0-9]{64}',source['revalidation']),'invalid-confluence-revalidation-binding')
    return source
