"""Synthetic-only R04/R05/R08 experiments. No runtime flags or persistent indexes.

The production baseline uses its existing tokenizer and domain.context.
The experimental rankers operate on an explicit, per-project frozen corpus.
They cannot be reached by RPC or DSH.
"""
from collections import Counter
from dataclasses import dataclass
import math
import re

from knowledge.server.domain import context, delta, integer, source_hints
from knowledge.server.indexes import CANDIDATE_LIMIT, MAX_TERMS, query_terms, terms
from knowledge.shared.trust import effective_claim
from knowledge.shared.util import JsonBudget, canonical_json, fit_read_response, require

_WORD = re.compile(r'\w+')
_QUALIFIED = re.compile(r'\w+(?:(?:\.|::)\w+)+')
RANKERS = ('baseline', 'split', 'idf', 'bm25')


def identifier_parts(word):
    """Split case, acronym, underscore and digit boundaries before casefold."""
    for segment in word.split('_'):
        if not segment:
            continue
        start = 0
        for i in range(1, len(segment)):
            p, c = segment[i-1], segment[i]
            n = segment[i+1] if i+1 < len(segment) else ''
            boundary = (p.isdigit() != c.isdigit() or
                        (p.islower() and c.isupper()) or
                        (p.isupper() and c.isupper() and n.islower()))
            if boundary:
                yield segment[start:i].casefold()
                start = i
        yield segment[start:].casefold()


def features(text):
    """Count whole words, qualified names, underscore aliases and components.

    Each derived feature is counted at most once per word occurrence.
    """
    full, aliases, parts = Counter(), Counter(), Counter()
    for word in _WORD.findall(text):
        original = word.casefold()
        full[original] += 1
        segments = tuple(dict.fromkeys(part.casefold() for part in word.split('_')
                                       if part and part.casefold()!=original))
        for segment in segments:
            aliases[segment] += 1
        for component in dict.fromkeys(identifier_parts(word)):
            if component != original and component not in segments:
                parts[component] += 1
    qualified = Counter(m.group().casefold() for m in _QUALIFIED.finditer(text))
    counts = full + aliases + parts + qualified
    order = tuple(dict.fromkeys([*qualified, *full, *aliases, *parts]))
    return counts, order


def complete_names(text):
    """Whole names and explicit underscore segments, never split case parts."""
    return frozenset([*(m.group().casefold() for m in _QUALIFIED.finditer(text)),
                      *(part.casefold() for word in _WORD.findall(text)
                        for part in (word, *word.split('_')) if part)])


@dataclass(frozen=True)
class Query:
    terms: tuple[str, ...]
    identifiers: frozenset[str]
    ordinary: frozenset[str]


def bounded_query(text):
    """All experimental relevance inputs share the same 128-term cap.

    A qualified name is a single explicit identifier: its embedded words
    cannot independently satisfy the exact-name guard.
    """
    admitted = features(text)[1][:MAX_TERMS]
    explicit = {m.group().casefold() for m in _QUALIFIED.finditer(text)}
    ordinary = set()
    for word in _WORD.findall(_QUALIFIED.sub(' ', text)):
        # V2/v10 are version qualifiers rather than stand-alone symbols.
        if not re.fullmatch(r'[vV]\d+',word) and ('_' in word or len(tuple(identifier_parts(word)))>1):
            explicit.add(word.casefold())
        else:
            ordinary.add(word.casefold())
    return Query(admitted, frozenset(explicit.intersection(admitted)),
                 frozenset(ordinary.intersection(admitted)))


def expanded_query(text):
    return bounded_query(text).terms


def idf(n, df):
    require(0 < df <= n, 'experiment-invalid-df')
    return math.log1p((n-df+0.5)/(df+0.5))


def bm25_factor(tf, dl, avgdl, *, k1=1.2, b=0.75):
    require(tf>0 and dl>0 and avgdl>0, 'experiment-invalid-tf')
    return tf*(k1+1)/(tf+k1*(1-b+b*dl/avgdl))


@dataclass(frozen=True)
class Ranked:
    id: str
    score: float
    matched: frozenset
    path_match: bool
    exact_matches: int = 0


def experimental_order(r):
    return (-r.path_match,-r.exact_matches,-round(r.score,10),r.id)


def guarded_candidates(query, shortlist):
    """Keep lexical context only when a requested identifier/path is anchored.

    Stand-alone natural words can bring independent evidence once the anchor
    exists; components of an unrecognized name alone cannot do so.
    """
    if not query.identifiers:
        return shortlist
    if not any(r.exact_matches or r.path_match for r in shortlist):
        return []
    return [r for r in shortlist if r.exact_matches or r.path_match or r.matched & query.ordinary]


class Corpus:
    """One project and snapshot. Caller provides only active synthetic rows."""
    def __init__(self, project, scope, records, verified):
        self.project = project
        self.source = {'state':'captured','revision':scope['commit'],
                       'identity':scope['source_identity']}
        self.claims = {c['id']:c for c in records['claims']}
        self.evidence = {e['id']:e for e in records['evidence'] if e['status']=='active'}
        self.verified = frozenset(verified)
        self.counts = {i:features(c['statement'])[0] for i,c in self.claims.items()}
        self.raw = {i:set(terms(c['statement'])) for i,c in self.claims.items()}
        self.names = {i:complete_names(c['statement']) for i,c in self.claims.items()}
        self.lengths = {i:sum(w.values()) for i,w in self.counts.items()}
        self.df = Counter(t for w in self.counts.values() for t in w)
        self.n = len(self.claims)
        self.avgdl = sum(self.lengths.values())/self.n if self.n else 0

    def effective(self, identifier):
        c = effective_claim(self.claims[identifier], self.evidence)
        if c['status']!='CONFIRMED' or identifier not in self.verified:
            return dict(c,status='NEEDS_HUMAN_CONFIRMATION',last_verified=None)
        return c

    def eligible(self, request):
        require(type(request.get('include_unconfirmed',True)) is bool,'experiment-invalid-authority-policy')
        if request.get('include_unconfirmed',True):
            return tuple(self.claims)
        return tuple(i for i in self.claims if self.effective(i)['status']=='CONFIRMED')

    def evidence_paths(self, identifier):
        return {self.evidence[p]['source'] for p in self.claims[identifier]['evidence']
                if p in self.evidence and isinstance(self.evidence[p]['source'],str)}

    def subset(self, ids):
        claims = [self.claims[i] for i in ids]
        proofs = {e for c in claims for e in c['evidence']}
        return {'claims':claims,'evidence':[self.evidence[e] for e in sorted(proofs) if e in self.evidence],
                'relationships':[]}

    def baseline_candidates(self, request):
        """Offline approximation of existing SQL selection, not SQL timings.

        The exact production domain ranker and packer execute on these rows.
        SQL path bonus counts distinct matching evidence records.
        """
        query = set(query_terms(request['task']))
        paths = set(source_hints(request))
        scored = []
        for i in self.eligible(request):
            path_count = sum(1 for p in self.claims[i]['evidence']
                             if p in self.evidence and isinstance(self.evidence[p]['source'],str)
                             and self.evidence[p]['source'] in paths)
            score = len(query & self.raw[i]) + (128+path_count if path_count else 0)
            if score:
                scored.append((score,i))
        return [i for _,i in sorted(scored,key=lambda x:(-x[0],x[1]))[:CANDIDATE_LIMIT]]

    def exact_count(self, identifier, query):
        return len(query.identifiers & self.names[identifier])

    def experimental_candidates(self, request, query=None):
        """Independent bounded lexical shortlist, shared by all three rankers.

        Candidate selection is deliberately broad. Exact/path candidates get
        priority before the cap, and semantic name guarding happens in rank().
        """
        query = query if query is not None else bounded_query(request['task'])
        paths = set(source_hints(request))
        admitted = set(query.terms)
        found = []
        for i in self.eligible(request):
            matched = frozenset(admitted & self.counts[i].keys())
            path_match = bool(paths & self.evidence_paths(i))
            exact = self.exact_count(i,query)
            if matched or path_match:
                found.append(Ranked(i,len(matched)+2*exact+128*path_match,
                                    matched,path_match,exact))
        return sorted(found,key=experimental_order)[:CANDIDATE_LIMIT]

    def rank(self, request, mode, *, candidates=None, query=None):
        require(mode in RANKERS,'experiment-invalid-ranker')
        query = query if query is not None else bounded_query(request['task'])
        if mode=='baseline':
            ids = self.baseline_candidates(request) if candidates is None else candidates
            paths = set(source_hints(request))
            raw_words = set(_WORD.findall(request['task'].casefold()))
            ranked = []
            for i in ids:
                matched = raw_words & set(_WORD.findall(self.claims[i]['statement'].casefold()))
                path_match = bool(paths & self.evidence_paths(i))
                if matched or path_match:
                    ranked.append(Ranked(i,len(matched)+128*path_match,frozenset(matched),
                                         path_match,self.exact_count(i,query)))
            return sorted(ranked,key=lambda r:(-r.score,r.id))
        shortlist = self.experimental_candidates(request,query) if candidates is None else candidates
        ranked = []
        for candidate in guarded_candidates(query,shortlist):
            i = candidate.id
            if mode=='split':
                relevance = len(candidate.matched)
            else:
                relevance = sum(idf(self.n,self.df[t]) *
                                (bm25_factor(self.counts[i][t],self.lengths[i],self.avgdl) if mode=='bm25' else 1)
                                for t in sorted(candidate.matched))
            ranked.append(Ranked(i,relevance+2*candidate.exact_matches+128*candidate.path_match,
                                 candidate.matched,candidate.path_match,candidate.exact_matches))
        return sorted(ranked,key=experimental_order)

    def baseline(self, request, *, ids=None):
        ids = self.baseline_candidates(request) if ids is None else ids
        return context(self.subset(ids), request, 1, self.source, self.verified, len(ids)==CANDIDATE_LIMIT)


def byte_cost(items, existing):
    return sum(len(canonical_json(item).encode()) for item in items) + (len(items)-(not existing) if items else 0)


def pack(corpus, ranked, request, *, coverage=False, candidate_limit=None):
    """Experiment: rank order vs greedy novelty / incremental bytes.

    Original claims/proofs are never shortened and gold is not an input.
    Missing/inactive proof bundles are skipped rather than emitted as complete.
    The existing JsonBudget and delta implementation enforce the wire cap.
    """
    limit = integer(request.get('max_bytes',16000),1024,65536)
    max_items = integer(request.get('max_items',10),1,50)
    # Construct the existing envelope without introducing a second wire type.
    if candidate_limit is None:
        candidate_limit = len(ranked)==CANDIDATE_LIMIT
    result = context({'claims':[],'evidence':[],'relationships':[]},
                     {k:v for k,v in request.items() if k!='known'},
                     1,corpus.source,corpus.verified,candidate_limit)
    result['result'] = 'matches-with-gaps' if ranked else 'no-match'
    tracker = JsonBudget(result,limit)
    seen,covered,paths = set(),set(),set()
    require(len(ranked)<=CANDIDATE_LIMIT and len({r.id for r in ranked})==len(ranked)
            and all(r.id in corpus.claims for r in ranked),'experiment-invalid-candidate-set')
    eligible=set(corpus.eligible(request))
    pending=[r for r in ranked if r.id in eligible]
    losses=Counter()
    if len(pending)!=len(ranked):
        losses['authority_filtered']=len(ranked)-len(pending)
    while pending and len(result['claims'])<max_items:
        feasible = []
        for r in pending:
            claim = corpus.effective(r.id)
            if not claim['evidence'] or any(p not in corpus.evidence for p in claim['evidence']):
                losses['missing_or_inactive_proof'] += 1
                continue
            proofs = [corpus.evidence[p] for p in claim['evidence'] if p not in seen]
            cost = byte_cost([claim],result['claims'])+byte_cost(proofs,result['evidence'])
            if tracker.size+cost>limit:
                losses['byte_limit'] += 1
                continue
            if not coverage:
                feasible.append((r,claim,proofs,0.0))
                continue
            # Relevance plus marginal lexical coverage and source diversity.
            # No expected facts, group IDs, or gold-based tuning.
            novel = len(r.matched-covered)
            new_path = bool(corpus.evidence_paths(r.id)-paths)
            utility = (r.score/max(ranked[0].score,1) + novel + 0.25*new_path)/max(cost,1)
            feasible.append((r,claim,proofs,utility))
        if not feasible:
            break
        if coverage:
            # Preserve the rank order of feasible exact-name/path bundles.
            # Utility-per-byte may only choose among the remaining bundles.
            protected = next((x for x in feasible if x[0].path_match or x[0].exact_matches),None)
            chosen = protected if protected is not None else min(feasible,key=lambda x:(-x[3],-x[0].score,x[0].id))
        else:
            chosen = feasible[0]
        r,claim,proofs,_ = chosen
        require(tracker.extend({'claims':[claim],'evidence':proofs}),'experiment-budget-accounting')
        seen.update(p['id'] for p in proofs)
        covered.update(r.matched)
        paths.update(corpus.evidence_paths(r.id))
        pending = [x[0] for x in feasible if x[0].id!=r.id]
    if pending and len(result['claims'])==max_items:
        losses['item_limit'] += len(pending)
    if not result['claims']:
        result['result']='no-match'
    return fit_read_response(delta(result,request,corpus.source,limit),limit),dict(losses)


def delivered_ids(response):
    return ({c['id'] for c in response['claims']} |
            {c['id'] for c in response.get('context_delivery',{}).get('unchanged',[])})


def pack_budget_coverage(corpus, ranked, request, *, candidate_limit=None):
    """Repack only for byte pressure, preserving already delivered anchors."""
    response,losses = pack(corpus,ranked,request,candidate_limit=candidate_limit)
    if not (response['ok'] and losses.get('byte_limit') and request.get('max_items',10)>1 and not source_hints(request)):
        return response,losses
    alternate,alternate_losses = pack(corpus,ranked,request,coverage=True,candidate_limit=candidate_limit)
    protected = {r.id for r in ranked if r.exact_matches or r.path_match}
    if alternate['ok'] and (protected & delivered_ids(response))<=delivered_ids(alternate):
        alternate_losses['budget_repack']=1
        return alternate,alternate_losses
    losses['budget_repack_rejected']=1
    return response,losses
