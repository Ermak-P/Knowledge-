"""Keep host-specific dependencies out of the shared Knowledge core."""
import ast
from pathlib import Path
import unittest

from knowledge import core


class ArchitectureTests(unittest.TestCase):
    def test_core_does_not_import_adapters(self):
        forbidden = {'validation': {'store'}, 'project_commands': {'diagnostic_pages'},
                     'cr_knowledge': {'cr_workflow'},
                     'record_schema': {'store', 'store_control', 'store_plans', 'candidate_admission'},
                     'semantic_contract': {'semantic_index', 'store'},
                     'store_control': {'store'}, 'store_plans': {'store'},
                     'candidate_admission': {'store'}, 'discovery_resume': {'discovery'}}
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


    def test_core_direct_top_level_imports_have_no_cycles(self):
        from complexity_audit import audit
        report = audit(Path(__file__).resolve().parents[1])
        self.assertFalse(report['eager_import_cycles'], report['eager_import_cycles'])
