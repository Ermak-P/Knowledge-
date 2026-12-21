"""Lossless SQLite payload encoding. Logical JSON, IDs and approvals stay intact.

Only explicitly packed database cells use the reserved binary magic; ordinary
text and existing checkpoint BLOBs remain untouched. The checksum verifies the
exact original UTF-8 bytes, not a reserialized object.
"""
import hashlib
import struct
import zlib
from .util import require, KnowledgeError

MAGIC = b'KNOWLEDGE\0Z1\0'
MAX_BYTES = 512 * 1024 * 1024
HEADER = len(MAGIC) + 8 + 32


def pack(text):
    raw = text.encode('utf-8')
    if not 512 <= len(raw) <= MAX_BYTES:
        return text
    value = MAGIC + struct.pack('>Q',len(raw)) + hashlib.sha256(raw).digest() + zlib.compress(raw,1)
    return value if len(value) + 32 < len(raw) else text


def unpack(value):
    if not isinstance(value,bytes) or not value.startswith(MAGIC):
        return value
    try:
        require(len(value)>HEADER,'corrupt-packed-payload')
        size,=struct.unpack('>Q',value[len(MAGIC):len(MAGIC)+8])
        require(0<size<=MAX_BYTES,'corrupt-packed-payload')
        decoder=zlib.decompressobj()
        raw=decoder.decompress(value[HEADER:],size+1)
        require(len(raw)==size and decoder.eof and not decoder.unused_data and not decoder.unconsumed_tail,
                'corrupt-packed-payload')
        require(hashlib.sha256(raw).digest()==value[len(MAGIC)+8:HEADER],'corrupt-packed-payload')
        return raw.decode('utf-8')
    except (UnicodeError,zlib.error,struct.error) as error:
        raise KnowledgeError('corrupt-packed-payload') from error



# A source revision changes candidate IDs even when the operations are exactly
# the same. Share a zlib dictionary for that immutable content, while each
# candidate retains its full original logical bytes and own content checksum.
SHARED_MAGIC=b'KNOWLEDGE\0D1\0'
TEMPLATE_PREFIX='candidate-template-v1:'
SHARED_HEADER=len(SHARED_MAGIC)+8+32+32


def template(text):
    from .util import loads, canonical_json
    value=loads(text)
    if not isinstance(value,dict):return None
    if value.get('version')==2 and 'operations' in value:
        value.pop('source',None)
        for operation in value['operations']:
            if operation['payload']:
                operation['payload'].pop('captured_at',None)
                operation['payload'].pop('last_verified',None)
    elif value.get('version')==1 and set(value)=={'version','extractor','observation','candidate','source'}:
        value.pop('source')
        value.pop('candidate')
    else:return None
    # zlib only uses the last 32 KiB. Keep a valid UTF-8 dictionary.
    raw=canonical_json(value).encode('utf-8')[-32768:]
    while raw and raw[0]&0xc0==0x80:raw=raw[1:]
    return raw


def template_id(dictionary):
    return hashlib.sha256(dictionary).hexdigest()


def shared_pack(text,dictionary):
    raw=text.encode('utf-8')
    if not dictionary or not 512<=len(raw)<=MAX_BYTES:return pack(text)
    compressor=zlib.compressobj(1,zdict=dictionary)
    value=(SHARED_MAGIC+struct.pack('>Q',len(raw))+hashlib.sha256(raw).digest()
           +hashlib.sha256(dictionary).digest()+compressor.compress(raw)+compressor.flush())
    ordinary=pack(text)
    size=len(ordinary) if isinstance(ordinary,bytes) else len(raw)
    return value if len(value)+16<size else ordinary


def put_template(db,dictionary):
    identifier=template_id(dictionary)
    db.execute('INSERT OR IGNORE INTO metadata VALUES (?,?)',
               (TEMPLATE_PREFIX+identifier,pack(dictionary.decode('utf-8'))))
    require(db.template_dictionary(identifier)==dictionary,'corrupt-candidate-template')


def pack_candidate(db,text,share=False):
    if not share:return pack(text)
    dictionary=template(text)
    if not dictionary:return pack(text)
    value=shared_pack(text,dictionary)
    if isinstance(value,bytes) and value.startswith(SHARED_MAGIC):put_template(db,dictionary)
    return value


def shared_unpack(value,lookup):
    try:
        require(len(value)>SHARED_HEADER,'corrupt-packed-payload')
        size,=struct.unpack('>Q',value[len(SHARED_MAGIC):len(SHARED_MAGIC)+8])
        require(0<size<=MAX_BYTES,'corrupt-packed-payload')
        digest=value[len(SHARED_MAGIC)+8:len(SHARED_MAGIC)+40]
        key=value[len(SHARED_MAGIC)+40:SHARED_HEADER].hex()
        dictionary=lookup(key)
        require(hashlib.sha256(dictionary).hexdigest()==key,'corrupt-candidate-template')
        decoder=zlib.decompressobj(zdict=dictionary)
        raw=decoder.decompress(value[SHARED_HEADER:],size+1)
        require(len(raw)==size and decoder.eof and not decoder.unused_data and not decoder.unconsumed_tail
                and hashlib.sha256(raw).digest()==digest,'corrupt-packed-payload')
        return raw.decode('utf-8')
    except (UnicodeError,zlib.error,struct.error) as error:
        raise KnowledgeError('corrupt-packed-payload') from error


def row(cursor,values):
    return tuple(shared_unpack(value,cursor.connection.template_dictionary)
                 if isinstance(value,bytes) and value.startswith(SHARED_MAGIC)
                 else unpack(value) for value in values)
