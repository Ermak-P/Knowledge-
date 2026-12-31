"""Admission checks for user instructions and observed source text."""
import re
from .util import require

def clean_text(text):
    require(isinstance(text,str) and 0<len(text)<=8000, 'invalid-teaching-text')
    reject_secrets(text)
    return ' '.join(text.split())

def reject_secrets(text):
    require(not re.search(r'(?i)(?:password|api[_-]?key|access[_-]?token|secret)\s*[:=]\s*\S+|-----BEGIN .*PRIVATE KEY|\bBearer\s+\S+|\b(?:sk-|ghp_)[a-zA-Z0-9_-]{20,}|https?://[^/\s]+:[^/@\s]+@|--(?:password|token|secret)(?:[ =]|\\u0020)',text),'memory-secret-denied')
