"""Lossless file-reference encoding for server-owned semantic graphs.

Digests remain digests of the original public objects. Readers reconstruct
the complete proof before checking them. File ids are private to a scope.
"""
from knowledge.shared.util import canonical_json, digest, loads, require
from .indexes import insert_rows, chunks, placeholders

ERROR = 'semantic-index-integrity-failure'


def map_proofs(value, kind, transform):
    if kind == 'graph':
        result = dict(value)
        if 'components' in value:
            result['components'] = [dict(x, evidence=[transform(p) for p in x['evidence']]) for x in value['components']]
        if 'connections' in value:
            result['connections'] = [dict(x, evidence=transform(x['evidence'])) for x in value['connections']]
        return result
    if kind == 'node':
        return dict(value, evidence=[transform(p) for p in value['evidence']])
    require(kind in ('edge', 'di'), ERROR)
    return dict(value, evidence=transform(value['evidence']))


def iter_proofs(value,kind):
    """Visit proof references without constructing a discarded graph copy."""
    if kind=='graph':
        for item in value.get('components',()):
            yield from item['evidence']
        for item in value.get('connections',()):
            yield item['evidence']
    elif kind=='node':
        yield from value['evidence']
    else:
        require(kind in ('edge','di'),ERROR)
        yield value['evidence']


class Encoder:
    def __init__(self, revision):
        self.revision = revision
        self.files = {}

    def proof(self, value):
        require(isinstance(value, dict) and set(value) == {'path','blob','content_hash','revision','line','column'}
                and value['revision'] == self.revision, ERROR)
        path = value['path']
        entry = (value['blob'], value['content_hash'])
        if path not in self.files:
            self.files[path] = (len(self.files)+1, *entry)
        file_id, blob, hashed = self.files[path]
        require((blob, hashed) == entry, ERROR)
        return {'file_id':file_id,'line':value['line'],'column':value['column']}

    def encode(self, value, kind):
        return canonical_json(map_proofs(value,kind,self.proof))

    def publish_files(self,c,pid,scope):
        insert_rows(c,'semantic_files',('project_id','scope','file_id','path','blob','content_hash'),
                    ((pid,scope,i,path,blob,h) for path,(i,blob,h) in self.files.items()))


def checked(raw, hashed):
    value=loads(raw)
    require(digest(value)==hashed,ERROR)
    return value


class Reader:
    def __init__(self,c,pid,scope,revision):
        self.c=c;self.pid=pid;self.scope=scope;self.revision=revision
        self.files={}

    @staticmethod
    def from_mapping(revision, files):
        r=Reader(None,None,None,revision)
        r.files=dict(files)
        return r

    def _need(self, proof, ids):
        require(isinstance(proof,dict) and set(proof)=={'file_id','line','column'}
                and type(proof['file_id']) is int and proof['file_id']>0,ERROR)
        if proof['file_id'] not in self.files:ids.add(proof['file_id'])
        return proof

    def _expand(self, proof):
        path,blob,hashed=self.files[proof['file_id']]
        return {'path':path,'blob':blob,'content_hash':hashed,'revision':self.revision,
                'line':proof['line'],'column':proof['column']}

    def decode_many(self, rows, kind):
        """One lookup per bounded group of previously unseen files, not per proof."""
        return self.decode_values([(loads(raw),hashed) for raw,hashed in rows],kind)

    def decode_values(self, values, kind):
        # The typed test store already has decoded fields; keep exactly the
        # same batched proof reconstruction and public digest checks.
        values=tuple(values)
        ids=set()
        for value,_ in values:
            for proof in iter_proofs(value,kind):self._need(proof,ids)
        for part in chunks(sorted(ids)):
            require(self.c is not None,ERROR)
            for i,path,blob,hashed in self.c.execute(
                'SELECT file_id,path,blob,content_hash FROM kn.semantic_files WHERE project_id=? AND scope=? AND file_id IN ('+placeholders(len(part))+')',
                self.pid,self.scope,*part):
                self.files[i]=(path,blob,hashed)
        require(ids<=self.files.keys(),ERROR)
        result=[]
        for value,hashed in values:
            restored=map_proofs(value,kind,self._expand)
            require(digest(restored)==hashed,ERROR)
            result.append(restored)
        return result

    def decode(self, raw, hashed, kind):
        return self.decode_many([(raw,hashed)],kind)[0]


def read_graph(c,pid,scope,raw,hashed):
    value=loads(raw)
    reader=Reader(c,pid,scope,value['revision'])
    return reader.decode_values([(value,hashed)],'graph')[0],reader
