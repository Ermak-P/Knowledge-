"""Provided lexical ranking/assembly, refactored to consume an in-memory snapshot."""
from .read_metrics import measured
from copy import deepcopy
from functools import lru_cache
import json
import math
import re
from .util import canonical_json, digest, canonical_source

VERSION = 'context-engine-v2'
CONFIRMED = 'CONFIRMED'
DEFAULT_MAX_TOKENS = 2000
DEFAULT_MAX_ITEMS = 10
TOKEN_ESTIMATION = 'utf8-bytes/4'
# Weight of a camel-case fragment match relative to a full-token match.
# A compound identifier in the query (TargetId -> target/id) is a stronger
# signal in its full form than in its generic parts; fragments still match
# (retrieval is not lost), they are only down-weighted.
from contextvars import ContextVar
ROLE_PROFILE=ContextVar('knowledge_retrieval_role',default=None)
ROLE_PREFERENCES={'planning':{'architecture','business_rule'},'coding':{'technical_fact'},
                  'testing':{'business_rule','technical_fact'},'refactoring':{'architecture','technical_fact'},
                  'verification':{'business_rule','technical_fact'},'reviewing':{'architecture','business_rule'},
                  'discovery':{'architecture','technical_fact'}}

FRAGMENT_WEIGHT = 0.5

_WORD = re.compile(r'[^\W_]+', re.UNICODE)
_CAMEL = re.compile(r'(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])')

STOPWORDS = frozenset((
    # English
    'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'of', 'in', 'on', 'at',
    'to', 'for', 'from', 'by', 'with', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'where',
    'why', 'how', 'what', 'which', 'who', 'whom', 'this', 'that', 'these', 'those', 'it', 'its',
    'as', 'do', 'does', 'did', 'can', 'could', 'should', 'would', 'may', 'might', 'will', 'shall',
    'there', 'here', 'not', 'no', 'about', 'into', 'over', 'under', 'between', 'out', 'up', 'down',
    'off', 'again', 'further', 'once', 'please', 'tell', 'explain', 'describe', 'list', 'show',
    'give', 'need', 'needs', 'know', 'understand', 'use', 'using', 'used', 'via', 'per',
    # Russian
    'и', 'в', 'на', 'по', 'с', 'из', 'о', 'об', 'а', 'но', 'или', 'если', 'то', 'что', 'кто',
    'где', 'когда', 'почему', 'как', 'который', 'которая', 'которые', 'это', 'тот', 'та', 'те',
    'этот', 'эта', 'эти', 'их', 'его', 'ее', 'мой', 'твой', 'наш', 'ваш', 'не', 'ни', 'же', 'бы',
    'ли', 'за', 'до', 'у', 'от', 'про', 'при', 'через', 'между', 'среди', 'очень', 'более',
    'меньше', 'чем', 'для', 'к', 'во', 'вне', 'внутри', 'около', 'там', 'здесь', 'тут', 'так',
    'тоже', 'также', 'лишь', 'только', 'даже', 'уже', 'ещё', 'еще', 'всегда', 'никогда', 'много',
    'мало', 'сколько', 'какой', 'какая', 'какие', 'чей', 'чья', 'чьи', 'пожалуйста', 'расскажи',
    'объясни', 'опиши', 'перечисли', 'покажи', 'дай', 'нужно', 'надо', 'знать', 'понять',
    'использовать', 'используется', 'есть', 'нет', 'да', 'был', 'была', 'было', 'были', 'будет',
    'будут',
))

# Curated v1 synonym table (deterministic, documented in docs/context-engine.md).
SYNONYMS = {
    'permission': {'permission', 'permissions', 'role', 'roles', 'right', 'rights', 'access',
                   'approve', 'approved', 'approval', 'approver'},
    'check': {'check', 'checks', 'validation', 'validate', 'validator', 'verified', 'verify'},
    'state': {'state', 'states', 'status', 'statuses'},
    'generate': {'generate', 'generates', 'generated', 'generation', 'create', 'creates',
                 'created', 'creation'},
    'database': {'database', 'databases', 'db', 'table', 'tables', 'persistence', 'persist',
                 'persisted'},
    'configuration': {'configuration', 'config', 'configs', 'configured'},
    'publish': {'publish', 'publishes', 'published', 'publishing', 'publication', 'publications',
                'republish', 'republished', 'republishing'},
}

# Cross-lingual (RU -> EN) alias stems for historical domain terms. Retrieval is
# lexical and the canonical claim statements are English, so a Russian prompt
# (e.g. the Stage 7.4 BSS scenario) otherwise matches only claims that happen to
# contain the literal Russian token (baseline: the exact BSS prompt retrieved just
# 4 high-level business_rule claims). A query token that STARTS WITH a RU stem is
# bridged to the EN canonical term so the English claim vocabulary becomes
# reachable. Curated v1, deterministic; documented in docs/context-engine.md.
CROSS_LINGUAL = {
    'контент': 'content',
    'кампан': 'campaign',
    'статистик': 'statistics',
    'процесс': 'process',
    'создан': 'create',
    'отображ': 'display',
    'публикац': 'publish',
    'дистрибуц': 'distribution',
    'распределен': 'distribution',
    'разрешен': 'permission',
    'права': 'permission',
    'право': 'permission',
    'правам': 'permission',
    'правом': 'permission',
    'доступ': 'access',
    'рол': 'role',
    'согласован': 'approval',
    'провер': 'check',
    'валидац': 'validation',
    'состояни': 'state',
    'статус': 'status',
    'конфигурац': 'configuration',
    'настрой': 'configuration',
    'генерац': 'generate',
    'таблиц': 'table',
    'пользовател': 'user',
    'архитектур': 'architecture',
    'зависимост': 'dependency',
    'интерфейс': 'interface',
    'тест': 'test',
}


def split_query(text):
    """Query tokens as (primary, fragments): full word runs vs camel-case parts.

    A fragment that is also an explicitly typed word stays primary
    ("TargetId and target" -> primary {targetid, target}, fragments {id})."""
    primary, fragments = set(), set()
    for run in _WORD.findall(text or ''):
        primary.add(run.lower())
        if any(character.isupper() for character in run):
            for part in _CAMEL.split(run):
                if part:
                    fragments.add(part.lower())
    fragments -= primary
    return primary, fragments


def tokenize(text):
    """Lowercase word tokens (Latin, digits, Cyrillic) plus camel-case identifier splits."""
    primary, fragments = split_query(text)
    return primary | fragments


@lru_cache(maxsize=2048)
def _document_tokens(text):
    # Cache only immutable lexical data, never claims, source trust or results.
    return frozenset(tokenize(text))


def _canonical_form(token):
    """Naive English normalization (s/ed suffixes) applied to both sides.
    'ing' is not stripped: it over-stems (accounting -> account false positive)."""
    for suffix in ('s', 'ed'):
        if len(token) > len(suffix) + 2 and token.endswith(suffix):
            return token[:-len(suffix)]
    return token


_SYNONYM_LOOKUP = {}
for _key, _members in SYNONYMS.items():
    _group = {_key, *_members}
    for _member in _group:
        _SYNONYM_LOOKUP.setdefault(_canonical_form(_member), set()).update(_group)


def expand(tokens):
    """Stopword-free query tokens in canonical form, plus curated synonyms and a
    cross-lingual (RU->EN) bridge for core domain terms (see CROSS_LINGUAL)."""
    expanded = set()
    for token in tokens:
        expanded.add(_canonical_form(token))
        expanded.update(_canonical_form(synonym)
                        for synonym in _SYNONYM_LOOKUP.get(_canonical_form(token), ()))
        for ru_stem, en_term in CROSS_LINGUAL.items():
            if token.startswith(ru_stem):
                canonical = _canonical_form(en_term)
                expanded.add(canonical)
                expanded.update(_canonical_form(synonym) for synonym in _SYNONYM_LOOKUP.get(canonical, ()))
    return expanded


def estimated_tokens(text):
    """Deterministic token estimate: UTF-8 bytes / 4 (documented heuristic, not a tokenizer)."""
    return max(1, len(text.encode('utf-8')) // 4)


def conflict_ref(claim_id, partner_id, partner_claim):
    if partner_claim is None:
        note='conflict partner record missing; canonical dataset must be revalidated'
    elif partner_claim['status'] != CONFIRMED:
        note='partner is not CONFIRMED; historical/uncertain assertion, not an active rule'
    else:
        note='both sides CONFIRMED; unresolved conflict requires human decision'
    return {'claim_id':claim_id,'partner_id':partner_id,
            'partner_status':partner_claim['status'] if partner_claim else None,
            'partner_statement':partner_claim['statement'] if partner_claim else None,
            'partner_confirmed':bool(partner_claim and partner_claim['status']==CONFIRMED),
            'note':note}


def entry(claim):
    value={k:deepcopy(claim[k]) for k in ('id','status','type','statement','last_verified','provenance','conflicts_with','depends_on')}
    freshness=claim.get('_revision_state',{}).get('freshness',{}).get('evidence',{})
    # The canonical link is retained for audit until the deletion plan is
    # applied. A claim with independent current proof can be delivered without
    # presenting the confirmed-deleted source as an active supporting ref.
    evidence_ids=[i for i in claim['evidence'] if freshness.get(i)!='confluence-page-confirmed-deleted']
    value.update(confirmed=claim['status']=='CONFIRMED',evidence_ids=evidence_ids,revision=claim.get('_revision_state',{}).get('revision'))
    if '_revision_state' in claim:value['current']=deepcopy(claim['_revision_state'])
    from .trust import DOCUMENT_PREFIX
    if claim['provenance']['method'].startswith(DOCUMENT_PREFIX):
        value.update(authority='registered-document-text',implementation_verified=False,
                     document_role=claim['provenance']['method'][len(DOCUMENT_PREFIX):])
    return value


def matches_source(item, paths):
    # LSP hints are repository-relative paths, not source identities or proof.
    source = item['source']
    if isinstance(source, dict) and source.get('kind') == 'confluence':
        return False
    path = canonical_source(item)
    location = _reference(item.get('location'))
    return path in paths or (isinstance(location, str) and location.startswith(path+'#L') and location in paths)


def evidence_ref(item):
    return {'id':item['id'],'provenance':item['provenance'],'status':item['status'],'source':canonical_source(item),
        'location':_reference(item.get('location'))}


def prepare_rank(records):
    """Build immutable lexical postings from one verified canonical view.

    Tokenization and document frequency do not depend on the query. Actual
    evidence validity, confidence and source-path boosts are evaluated later.
    """
    evidence = {item['id']: item for item in records['evidence']}
    docs = []
    postings = {}
    frequency = {}
    for claim in records['claims']:
        evidence_items = [evidence[i] for i in claim['evidence'] if i in evidence]
        evidence_text = ' '.join(
            ' '.join(part for part in (canonical_source(item), _reference(item.get('location')),
                                       item.get('description', '')) if part)
            for item in evidence_items)
        doc = {
            'claim': claim,
            'id_tokens': _document_tokens(claim['id']),
            'statement_tokens': _document_tokens(claim['statement']) if len(claim['statement']) <= 8192 else tokenize(claim['statement']),
            'evidence_tokens': _document_tokens(evidence_text) if len(evidence_text) <= 8192 else tokenize(evidence_text),
            'evidence_items': evidence_items,
            'category': claim['id'].split('.', 1)[0],
        }
        ordinal = len(docs)
        docs.append(doc)
        for token in {_canonical_form(t) for t in doc['id_tokens'] | doc['statement_tokens'] | doc['evidence_tokens']}:
            frequency[token] = frequency.get(token, 0) + 1
            postings.setdefault(token, set()).add(ordinal)
    return docs, frequency, postings


class ContextEngine:
    """Read-only retrieval and context assembly over validated canonical records."""

    @measured('ranking')
    def rank(self, records, task, include_unconfirmed=False, *, source_paths=(), provisional=False, focus=False, prepared=None):
        task_lower = task.lower()
        primary_raw, fragment_raw = split_query(task)
        query_primary = expand(primary_raw - STOPWORDS)
        query_fragments = expand(fragment_raw - STOPWORDS) - query_primary
        query = query_primary | query_fragments
        docs, doc_frequency, postings = prepared if prepared is not None else prepare_rank(records)
        total = len(docs)

        # A project-wide namespace/path token must not turn a focused question
        # into a match against almost every record. Retain common terms only
        # when no more discriminating query term occurs in the corpus.
        if focus:
            rare={token for token in query if 0 < doc_frequency.get(token,0) <= max(1,total*0.5)}
            if rare:
                query_primary &= rare
                query_fragments &= rare
                query=query_primary | query_fragments

        # All hit tokens occur in docs. Cache IDF by canonical form so suffix
        # variants use the same document frequency and logarithm.
        idf={token:math.log(1.0 + (total + 1) / (1.0 + doc_frequency[token]))
             for token in query if token in doc_frequency}

        def hits(doc_tokens):
            """(primary_hits, fragment_hits): doc tokens matching the query, split by strength."""
            primary = {token for token in doc_tokens if _canonical_form(token) in query_primary}
            fragment = {token for token in doc_tokens if _canonical_form(token) in query_fragments}
            return primary, fragment

        def weighted_sum(hit):
            primary, fragment = hit
            return sum(idf[_canonical_form(t)] for t in primary) + FRAGMENT_WEIGHT * sum(idf[_canonical_form(t)] for t in fragment)

        candidates = []
        # The token postings handle the common narrow query. Exact IDs,
        # explicit categories/types and path hints can also match without a
        # token hit, so retain these candidates before scoring.
        selected = set().union(*(postings.get(t, ()) for t in query))
        for ordinal, doc in enumerate(docs):
            claim = doc['claim']
            if (claim['id'].lower() in task_lower or doc['category'] in query
                    or claim['type'] in task_lower or claim['type'].replace('_', ' ') in task_lower
                    or source_paths and any(matches_source(e, source_paths) for e in doc['evidence_items'])):
                selected.add(ordinal)
        for ordinal in selected:
            doc = docs[ordinal]
            claim = doc['claim']
            if claim['status'] != CONFIRMED and not include_unconfirmed:
                continue
            breakdown = {}
            if claim['id'].lower() in task_lower:
                breakdown['id_exact'] = 100.0
            id_hits = hits(doc['id_tokens'])
            if any(id_hits):
                breakdown['id_tokens'] = round(min(15.0, 3.0 * weighted_sum(id_hits)), 6)
            statement_hits = hits(doc['statement_tokens'])
            if any(statement_hits):
                breakdown['statement'] = round(weighted_sum(statement_hits), 6)
            if doc['category'] in query:
                breakdown['category'] = 1.5
            if claim['type'] in task_lower or claim['type'].replace('_', ' ') in task_lower:
                breakdown['type'] = 2.0
            evidence_hits = hits(doc['evidence_tokens'])
            if any(evidence_hits):
                breakdown['evidence'] = round(min(5.0, 0.5 * weighted_sum(evidence_hits)), 6)
            if source_paths:
                from .discovery_freshness import CURRENT_EVIDENCE
                freshness = claim.get('_revision_state', {}).get('freshness', {}).get('evidence', {})
                if any(matches_source(item, source_paths) and item['status'] == 'active'
                       and (provisional or freshness.get(item['id']) in CURRENT_EVIDENCE) for item in doc['evidence_items']):
                    breakdown['source_path'] = 20.0
            if not breakdown:
                continue
            # Role changes ordering of already relevant results only; never
            # invents a match or weakens exact ID/source and freshness checks.
            if claim['type'] in ROLE_PREFERENCES.get(ROLE_PROFILE.get(),()):
                breakdown['role_preference']=0.75
            quality = sum(1 for item in doc['evidence_items']
                          if item['status'] == 'active'
                          and item['type'] in ('direct-authoritative', 'direct-technical')
                          and item.get('location'))
            if quality:
                breakdown['evidence_quality'] = round(0.25 * min(4, quality), 6)
            if claim['status'] == CONFIRMED:
                breakdown['status_confirmed'] = 0.5
            if claim['last_verified'] is not None:
                breakdown['freshness'] = 0.25
            candidates.append((round(sum(breakdown.values()), 6), claim['id'], doc))
        candidates.sort(key=lambda item: (-item[0], item[1]))
        return candidates

    @measured('assembly')
    def assemble(self, records, task, max_tokens=DEFAULT_MAX_TOKENS,
                 include_unconfirmed=False, max_items=DEFAULT_MAX_ITEMS, *, source_paths=(), rank_order=None):
        claims=records['claims']
        claims_by_id={claim['id']:claim for claim in reversed(claims)}
        evidence={item['id']:item for item in records['evidence']}
        candidates=self.rank(records,task,include_unconfirmed,source_paths=source_paths)
        if rank_order is not None:
            order={identifier:index for index,identifier in enumerate(rank_order)}
            candidates=sorted((item for item in candidates if item[1] in order),key=lambda item:order[item[1]])
        self.candidate_ids=frozenset(item[1] for item in candidates)

        fingerprint = 'sha256:' + digest({
            'claims': sorted(claims, key=canonical_json),
            'evidence': sorted(records['evidence'], key=canonical_json),
            'relationships': sorted(records['relationships'], key=canonical_json)})
        result = {
            'command': 'context',
            'ok': True,
            'engine_version': VERSION,
            'result': 'matches',
            'message': None,
            'claims': [],
            'evidence': [],
            'conflicts': [],
            'truncation': {'candidates': len(candidates), 'returned': 0, 'dropped': 0, 'reason': None},
            'budget': {'max_tokens': max_tokens, 'estimated_tokens': 0, 'estimation': TOKEN_ESTIMATION},
        }
        result['view'] = 'compact'
        result['knowledge_base'] = {'fingerprint': fingerprint}

        def size(payload):
            return estimated_tokens(json.dumps(payload, sort_keys=True, ensure_ascii=False))

        # Lists use the default JSON separators here, matching size(). Only
        # newly appended records need serialization for each budget trial.
        used_bytes = len(json.dumps(result, sort_keys=True, ensure_ascii=False).encode('utf-8'))
        selected_evidence = set()
        conflict_pairs = set()
        reason = None
        for _, _, doc in candidates:
            if len(result['claims']) >= max_items:
                reason = 'max-items'
                break
            claim = doc['claim']
            new_evidence = [i for i in claim['evidence'] if i in evidence and i not in selected_evidence]
            new_conflicts = []
            for partner in claim['conflicts_with']:
                pair = tuple(sorted((claim['id'], partner)))
                if pair in conflict_pairs:
                    continue
                partner_claim = claims_by_id.get(partner)
                new_conflicts.append(conflict_ref(claim['id'],partner,partner_claim))
            additions = {'claims': [entry(claim)],
                         'evidence': [evidence_ref(evidence[i]) for i in new_evidence],
                         'conflicts': new_conflicts}
            added_bytes = sum(
                len(json.dumps(item, sort_keys=True, ensure_ascii=False).encode('utf-8')) + (2 if index or result[key] else 0)
                for key, items in additions.items() for index, item in enumerate(items))
            if max(1, (used_bytes + added_bytes) // 4) > max_tokens:
                reason = 'budget-exhausted-by-envelope' if not result['claims'] else 'token-budget'
                break
            for key, items in additions.items():
                result[key].extend(items)
            used_bytes += added_bytes
            conflict_pairs.update(tuple(sorted((ref['claim_id'], ref['partner_id']))) for ref in new_conflicts)
            selected_evidence.update(new_evidence)
        result['truncation'].update(returned=len(result['claims']),
                                    dropped=len(candidates) - len(result['claims']),
                                    reason=reason)
        if not candidates:
            result['result'] = 'insufficient-evidence'
            result['message'] = ('No canonical claim matches the query under the status policy '
                                 'and lexical retrieval; no architecture knowledge is asserted for this question.')
        result['budget']['estimated_tokens'] = size(result)
        return result


def _reference(value):
    if isinstance(value, dict):
        return value.get('reference')
    return value
