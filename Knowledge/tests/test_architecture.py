"""Keep host-specific dependencies out of the shared Knowledge core."""
import ast
from pathlib import Path
import unittest

from knowledge import core


class ArchitectureTests(unittest.TestCase):
    def test_core_does_not_import_adapters(self):
        forbidden = {'validation': {'store'}, 'project_commands': {'diagnostic_pages'},
                     'cr_knowledge': {'cr_workflow'}}
        root = Path(core.__file__).parent
        for path in root.rglob('*.py'):
            for node in ast.walk(ast.parse(path.read_text(encoding='utf-8'))):
                if isinstance(node, ast.Import):
                    names = [alias.name for alias in node.names]
                elif isinstance(node, ast.ImportFrom):
                    names = [node.module or '']
                    if node.level >= 2 and not node.module:
                        names.extend(alias.name for alias in node.names)
                else:
                    continue
                for name in names:
                    self.assertFalse(name == 'adapters' or name.startswith(('adapters.', 'knowledge.adapters')), f'{path.name}:{node.lineno}: {name}')
                if isinstance(node, ast.ImportFrom) and node.level == 1 and not node.module:
                    names = [alias.name for alias in node.names]
                for name in names:
                    module = name.removeprefix('knowledge.core.').split('.')[0]
                    self.assertNotIn(module, forbidden.get(path.stem, ()), f'{path.name}:{node.lineno}: {name}')
