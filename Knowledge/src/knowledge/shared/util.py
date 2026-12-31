import hashlib
import json
import sys
import os
import tempfile
import time
import unicodedata
from pathlib import Path


def normalized(statement):
    """Historical operational-memory identity; intentionally unchanged."""
    return ' '.join(unicodedata.normalize('NFKC', statement).casefold().split())

def canonical_json(value):
    try:
        text=json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        text.encode('utf-8')  # Reject unpaired surrogates before hashing/writes/output.
        return text
    except (UnicodeError,TypeError,ValueError) as e:
        raise KnowledgeError('invalid-json-value') from e


class JsonBudget:
    """Track the exact canonical UTF-8 size of a JSON object incrementally.

    The caller owns the object but must update tracked fields only through
    this helper until finished. Appends across multiple lists are atomic.
    Elements must not be modified after insertion.
    """
    def __init__(self, value, limit):
        self.value = value
        self.limit = limit
        self.size = len(canonical_json(value).encode())

    def set(self, key, value):
        self.size += len(canonical_json(value).encode()) - len(canonical_json(self.value[key]).encode())
        self.value[key] = value

    def append(self, key, value):
        return self.extend({key: [value]})

    def extend(self, groups, *, replace=None):
        replace = replace or {}
        delta = 0
        for key, items in groups.items():
            current = self.value[key]
            if items:
                delta += sum(len(canonical_json(item).encode()) for item in items)
                delta += len(items) - (not current)
        for key, value in replace.items():
            delta += len(canonical_json(value).encode()) - len(canonical_json(self.value[key]).encode())
        if self.size + delta > self.limit:
            return False
        for key, items in groups.items():
            self.value[key].extend(items)
        self.value.update(replace)
        self.size += delta
        return True


def fit_read_response(value, max_bytes):
    """Enforce an already validated JSON byte budget at a read boundary."""
    if len(canonical_json(value).encode('utf-8')) <= max_bytes:
        return value
    if value.get('ok') is False and value.get('error'):
        return {'ok': False, 'error': value['error'], 'details_truncated': True}
    return {'ok': False, 'error': 'response-budget-exceeded', 'partial': True,
            'next_action': 'Reduce the diagnostic page size. Observe durable mutation status before retrying.'}


def emit_json(value):
    """CLI protocol bytes stay UTF-8 even with a redirected Windows ANSI stream."""
    text=canonical_json(value)+'\n'
    binary=getattr(sys.stdout,'buffer',None)
    if binary is None:sys.stdout.write(text)
    else:binary.write(text.encode('utf-8'))
    sys.stdout.flush()


def digest(value):
    return hashlib.sha256(canonical_json(value).encode()).hexdigest()


def fingerprint(value):
    return 'sha256:' + digest(value)


def canonical_source(record):
    value = record['source']
    return value.get('reference') if isinstance(value, dict) else value


class KnowledgeError(ValueError):
    def __init__(self, code, details=None):
        self.code, self.details = code, details
        super().__init__(code)


def require(condition, code, details=None):
    if not condition:
        raise KnowledgeError(code, details)


def loads(text):
    def pairs(items):
        result = {}
        for k, v in items:
            require(k not in result, 'duplicate-json-key')
            result[k] = v
        return result
    try:
        return json.loads(text, object_pairs_hook=pairs,
                          parse_constant=lambda _: require(False, 'nonfinite-json'))
    except (json.JSONDecodeError, UnicodeError) as e:
        raise KnowledgeError('invalid-json') from e


def read_text(path):
    """Persisted JSON is UTF-8, independent of the process locale."""
    try:
        return path.read_text(encoding='utf-8')
    except UnicodeError as e:
        raise KnowledgeError('invalid-utf8') from e


def read_document(path, expected, code):
    value=loads(read_text(path))
    require(isinstance(value,expected),code)
    return value


def write_json(path, value, *, compact=False):
    from .project import safe_path
    path = safe_path(Path(path))
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.scan-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as stream:
            if compact:
                stream.write(canonical_json(value))
            else:
                json.dump(value, stream, ensure_ascii=False, indent=2)
                stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        for attempt in range(20):
            try: os.replace(temporary, path); break
            except PermissionError as error:
                if os.name != 'nt' or getattr(error,'winerror',None) not in (5,32,33) or attempt == 19: raise
                time.sleep(.01)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
