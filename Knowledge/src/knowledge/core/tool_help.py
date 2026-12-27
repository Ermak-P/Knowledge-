"""Packaged operational help, independent of project and shared instructions."""
from .diagnostic_contract import contracts

TOOL_NAMES = {'knowledge_context', 'knowledge_get_claim', 'knowledge_get_evidence', 'knowledge_instructions',
              'knowledge_capabilities', 'knowledge_symbols', 'knowledge_impact','knowledge_tests','knowledge_traceability','knowledge_decisions','knowledge_overlay','knowledge_dictionary','knowledge_architecture','knowledge_runtime','knowledge_gaps', 'knowledge_scan', 'knowledge_scan_diagnostics', 'knowledge_submit_candidates',
              'knowledge_plan', 'knowledge_semantic_preflight', 'knowledge_change_review', 'knowledge_source_read', 'knowledge_confluence'}
READ_TOOLS = {'knowledge_context', 'knowledge_get_claim', 'knowledge_get_evidence',
              'knowledge_instructions', 'knowledge_capabilities', 'knowledge_symbols','knowledge_impact','knowledge_tests','knowledge_traceability','knowledge_decisions','knowledge_overlay','knowledge_dictionary','knowledge_architecture','knowledge_runtime','knowledge_gaps'}

SUBMISSION = {
    'proposals': [{
        'version': 2, 'operation': 'batch', 'reason': 'Reviewed source supports retiring this claim',
        'source': {'identity': '0' * 64, 'revision': None, 'kind': 'filesystem-no-history'},
        'operations': [{'action': 'retire', 'kind': 'claims', 'id': 'example.claim', 'expected': 1,
                        'payload': None, 'successor': None}],
    }],
}
HELP = {
    'knowledge_context': ('Find bounded relevant claims and evidence. Choose role planning/testing/coding/refactoring/verification/reviewing/discovery when applicable. If native C# LSP is available, pass up to 32 exact repo-relative .cs/.csproj paths as source_paths; append #L<one-based line> to match the precise stored Evidence location. Hints do not bypass freshness or prove semantic relations. Lexical declarations do not evaluate conditional compilation; query knowledge_symbols for compiler-bound observations. Filter diagnostics explain withheld matches. Documented excerpts prove the registered document text only, not implementation.', {'task': 'Find persistence configuration'}),
    'knowledge_symbols': ('Read exact Roslyn symbols and bounded inbound/outbound relationships from an optional verified primary snapshot. Match the symbol name, documentation ID, exact signature or ID. Limit to project/source_path when ambiguous. An index may be missing, stale or partial; use lexical knowledge_context and live LSP hints in that case. Never treat absence as proof.', {'query':'Calculate','direction':'incoming','depth':2}),
    'knowledge_impact': ('Read conservative static change impact, project consumers, public contracts, linked requirements and NUnit candidates. Use exact symbol query or repo paths; optional base/head exact commits. Missing graph coverage is not proof of no impact.', {'query':'Calculate'}),
    'knowledge_tests': ('Find NUnit compiler-bound test methods, static dependencies, lifecycle methods and explicitly imported NUnit XML observations. Mixed pass/fail at the same scope is only potential flakiness; static relation is not coverage.', {'query':'Calculate'}),
    'knowledge_traceability': ('Read reviewed versioned requirement links and their current/stale evidence. Missing links do not prove absence of implementation.', {'query':'requirement'}),
    'knowledge_decisions': ('Read explicit versioned architecture decisions, reasons, alternatives, constraints, source and review conditions. No automatic decision approval.', {'query':'NUnit'}),
    'knowledge_overlay': ('Read temporary primary, feature, staged and dirty source changes separately. Not canonical facts.', {'query':'Calculator'}),
    'knowledge_dictionary': ('Read reviewed project-local terminology and source freshness. Ambiguity is explicit.', {'query':'Тип лицензии'}),
    'knowledge_architecture': ('Read static project dependency map and source-bound relationship groups.', {}),
    'knowledge_runtime': ('Read operator-reported scoped monitoring aggregates. No live query or causal inference.', {}),
    'knowledge_gaps': ('Inspect known architecture, requirements, implementation, test and evidence review gaps. Follow next_cursor to check more confirmed claims and details_cursor for omitted findings in the same batch; restart after source/filter changes.', {}),
    'knowledge_get_claim': ('Use an ID from context. Set history=true to read revisions.', {'identifier': 'example.claim'}),
    'knowledge_get_evidence': ('Use an evidence ID from a claim.', {'identifier': 'example.evidence'}),
    'knowledge_instructions': ('Omit the tool to list available help. Omit the name for a tool overview. Specify a project instruction name to query stored instructions.', {}),
    'knowledge_capabilities': ('Discover the current backend mode and supported tools.', {}),
    'knowledge_scan': ('Start a durable lexical scan, poll status, then inspect failures. If native LSP is available, investigate unresolved C# symbols or dependencies by navigation and knowledge_source_read; submit reviewed source-bound candidates normally. Missing LSP results never prove removal. Use resume for a compatible checkpoint and recover with scan_id for changed structured source or dialect policy.', {'action': 'status'}),
    'knowledge_scan_diagnostics': ('Discover candidate IDs with candidates, then pass candidate to inspect one. Request sections for all argument contracts.', {'section': 'candidates'}),
    'knowledge_source_read': ('Use an included relative file path. For LSP navigation, read the returned repository source at its line (LSP positions are zero-based; start_line is one-based). Record actual source lines and content_hash; navigation alone is not evidence. Continue at next_line and next_column when supplied.', {'path': 'appsettings.json'}),
    'knowledge_submit_candidates': ('Submit up to 100 reviewed, source-bound batch proposals. Replace the example source with the source identity from knowledge_source_read or a registered Confluence binding. Use current claim revisions and add linked evidence when adding claims. Submission never approves a plan. After an unknown outcome, inspect the queue before retrying.', SUBMISSION),
    'knowledge_semantic_preflight': ('Check semantic provider readiness and explicit test authorization before reviewing Git proposals.', {}),
    'knowledge_plan': ('Prepare, observe the job until terminal, and review dispositions. Apply only after explicit user authorization of the exact fingerprint. Observe status after an unknown outcome.', {'action': 'status'}),
    'knowledge_confluence': ('Observe scoped synchronization before advancing. Source snapshots require the configured Confluence integration.', {'action': 'status', 'request': {}}),
    'knowledge_change_review': ('Start a change review with CR/PR links and resume using its workflow session ID. Provide reviewed source snapshots and explicit user answers.', None),
}


def names(tool):
    return ['overview', 'sections'] if tool == 'knowledge_scan_diagnostics' else ['overview']


def builtin(tool, name, available):
    if tool is None or name == 'list':
        return {'ok': True, 'state': 'discovery', 'source': 'builtin',
                'instructions': {key: names(key) for key in sorted(available)}}
    if tool not in available:
        return None
    if name == 'sections' and tool == 'knowledge_scan_diagnostics':
        return {'ok': True, 'state': 'matched', 'source': 'builtin', 'tool': tool, 'name': name,
                'sections': contracts()}
    if name in (None, 'overview', tool):
        guidance, example = HELP[tool]
        return {'ok': True, 'state': 'matched', 'source': 'builtin', 'tool': tool, 'name': 'overview',
                'guidance': guidance, 'example': example, 'available_names': names(tool)}
    return None


def discovery_hint(value, tool, available):
    if value.get('state') == 'no-match':
        value['available_names'] = names(tool) if tool in available else []
        value['next_invocation'] = {'tool': tool} if tool in available else {}
    return value
