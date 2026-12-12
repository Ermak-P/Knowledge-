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
                    module = node.module or ''
                    if module in ('', 'knowledge.core'):
                        names = [module + '.' + alias.name if module else alias.name for alias in node.names]
                    else:
                        names = [module]
                else:
                    continue
                for name in names:
                    location = f'{path.name}:{node.lineno}: {name}'
                    self.assertFalse(name == 'adapters' or name.startswith(('adapters.', 'knowledge.adapters')), location)
                    module = name.removeprefix('knowledge.core.').split('.')[0]
                    self.assertNotIn(module, forbidden.get(path.stem, ()), location)
