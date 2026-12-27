"""Repeatable structural audit; no runtime imports or third-party dependencies.

The score is an AST branch count, not a measured runtime cost or formal
cyclomatic complexity. Lazy imports are listed separately from eager cycles.
"""
import argparse
import ast
import json
from pathlib import Path

DECISIONS = (ast.If, ast.IfExp, ast.For, ast.AsyncFor, ast.While, ast.Try,
             ast.ExceptHandler, ast.Match, ast.comprehension)


def score(node):
    return 1 + sum(int(isinstance(child, DECISIONS)) +
                   (len(child.values) - 1 if isinstance(child, ast.BoolOp) else 0)
                   for child in ast.walk(node))


def imports(node, modules):
    if isinstance(node, ast.ImportFrom):
        if node.level == 1 and not node.module:
            return {alias.name for alias in node.names} & modules
        if node.level == 1:
            return {node.module.split('.')[0]} & modules
        if node.module == 'knowledge.core':
            return {alias.name for alias in node.names} & modules
        if node.module and node.module.startswith('knowledge.core.'):
            return {node.module.split('.')[2]} & modules
    if isinstance(node, ast.Import):
        return {alias.name.split('.')[2] for alias in node.names
                if alias.name.startswith('knowledge.core.')} & modules
    return set()


def cycles(graph):
    """Report strongly connected groups of eager module imports."""
    def reachable(start):
        visited, pending = set(), [start]
        while pending:
            node = pending.pop()
            if node in visited:
                continue
            visited.add(node)
            pending.extend(graph[node] - visited)
        return visited

    closure = {node: reachable(node) for node in graph}
    groups = []
    remaining = set(graph)
    while remaining:
        node = min(remaining)
        group = {other for other in closure[node] if node in closure[other]}
        remaining -= group
        if len(group) > 1:
            groups.append(sorted(group))
    return groups


def audit(root):
    sources = root / 'src'
    paths = sorted(sources.rglob('*.py'))
    modules = {path.stem for path in (sources / 'knowledge' / 'core').glob('*.py')}
    eager, all_imports = {}, {}
    functions, classes = {}, {}
    for path in paths:
        tree = ast.parse(path.read_text(encoding='utf-8'))
        relative = path.relative_to(sources).as_posix()
        if path.parent.name == 'core':
            eager[path.stem] = set().union(*(imports(node, modules) for node in tree.body))
            all_imports[path.stem] = set().union(*(imports(node, modules) for node in ast.walk(tree)))
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                key = f'{relative}:{node.name}:{node.lineno}'
                info = {'lines': node.end_lineno - node.lineno + 1}
                if isinstance(node, ast.ClassDef):
                    info['methods'] = sum(isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef))
                                          for child in node.body)
                    classes[key] = info
                else:
                    info['score'] = score(node)
                    functions[key] = info
    ordered = lambda values, key: sorted(values.items(), key=lambda row: (-row[1][key], row[0]))
    js = list((root / 'dsh').glob('*.js'))
    return {
        'python_modules': len(paths),
        'python_lines': sum(len(p.read_text(encoding='utf-8').splitlines()) for p in paths),
        'js_modules': len(js),
        'js_lines': sum(len(p.read_text(encoding='utf-8').splitlines()) for p in js),
        'functions_over_50': sum(v['score'] > 50 for v in functions.values()),
        'largest_functions': ordered(functions, 'score')[:15],
        'largest_classes': ordered(classes, 'lines')[:10],
        'eager_import_cycles': cycles(eager),
        'all_import_cycles': cycles(all_imports),
        'highest_eager_fanout': sorted(((name, len(edges)) for name, edges in eager.items()),
                                      key=lambda row: (-row[1], row[0]))[:10],
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', nargs='?', type=Path, default=Path(__file__).resolve().parents[1])
    print(json.dumps(audit(parser.parse_args().root), indent=2))
