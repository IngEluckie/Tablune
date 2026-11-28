"""Protocol tests use the official client and a real local stdio subprocess."""
import hashlib
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import Client, StdioServerParameters
from tablune_mcp.server import create_server
from tablune_mcp import __version__
from test_projects import make_project


class McpTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.project = make_project(self.root / 'proyecto con espacios.tablune')

    async def test_stdio_modern_and_legacy_clients(self):
        server = StdioServerParameters(command=sys.executable,
                                       args=['-m', 'tablune_mcp', '--root', str(self.root)])
        before = hashlib.sha256(self.project.read_bytes()).hexdigest()
        for mode in ('auto', 'legacy'):
            with self.subTest(mode=mode):
                async with Client(server, mode=mode, read_timeout_seconds=15) as client:
                    listed = await client.list_tools()
                    self.assertEqual({t.name for t in listed.tools}, {
                        'server_info', 'list_projects', 'inspect_project', 'read_table',
                        'read_document', 'search_project', 'profile_table'})
                    for tool in listed.tools:
                        self.assertTrue(tool.annotations.read_only_hint)
                        self.assertFalse(tool.annotations.open_world_hint)
                        self.assertFalse(tool.annotations.destructive_hint)
                    catalog = await client.call_tool('list_projects')
                    self.assertFalse(catalog.is_error)
                    self.assertEqual(catalog.structured_content['totalFiles'], 1)
                    path = catalog.structured_content['projects'][0]['path']
                    inspect = await client.call_tool('inspect_project', {'path': path})
                    self.assertFalse(inspect.is_error)
                    snapshot = inspect.structured_content['source']['snapshot']
                    result = await client.call_tool('read_table', {'path': path, 'table_id': 'table-1',
                                                                  'cell_range': 'A2:B3',
                                                                  'expected_snapshot': snapshot})
                    self.assertFalse(result.is_error)
                    self.assertEqual(result.structured_content['rows'][0]['cells'][0]['display'], 'Pendiente')
                    profile = await client.call_tool('profile_table', {'path': path, 'table_id': 'table-1', 'columns': ['B']})
                    self.assertFalse(profile.is_error)
                    self.assertEqual(profile.structured_content['columns'][0]['numeric']['sum'], '0.6')
                    found = await client.call_tool('search_project', {'path': path, 'query': 'entrega'})
                    self.assertEqual(found.structured_content['matches'][0]['kind'], 'markdown')
                    doc = await client.call_tool('read_document', {'path': path, 'document_id': 'doc-1'})
                    self.assertIn('Plan', doc.structured_content['content'])
                    info = await client.call_tool('server_info')
                    self.assertTrue(info.structured_content['readOnly'])
                    self.assertEqual(info.structured_content['connectorVersion'], __version__)
        self.assertEqual(hashlib.sha256(self.project.read_bytes()).hexdigest(), before)

    async def test_tool_errors_do_not_break_following_calls(self):
        async with Client(create_server([self.root]), read_timeout_seconds=15) as client:
            bad_calls = [
                ('read_table', {'path': str(self.project), 'table_id': 'table-1', 'cell_range': 'A1:ZZ999'}),
                ('read_table', {'path': str(self.project), 'table_id': 'table-1', 'expected_snapshot': 'stale'}),
                ('list_projects', {'limit': -1}),
                ('read_document', {'path': str(self.project), 'document_id': 'doc-1', 'kind': 'execute'}),
                ('delete_project', {'path': str(self.project)}),
            ]
            for name, args in bad_calls:
                with self.subTest(tool=name):
                    result = await client.call_tool(name, args)
                    self.assertTrue(result.is_error)
            result = await client.call_tool('list_projects')
            self.assertFalse(result.is_error)


if __name__ == '__main__':
    unittest.main()
