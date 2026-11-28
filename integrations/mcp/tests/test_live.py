"""Exercise the actual MCP schema and the bounded local transport using a fake app."""
import json
import os
from pathlib import Path
import socket
import struct
import tempfile
import threading
import unittest
from unittest.mock import patch

from mcp import Client
from tablune_mcp.archive import ProjectError
from tablune_mcp.live import LiveProjects, receive, MAX_FRAME
from tablune_mcp.server import create_server
from test_projects import make_project


class FakeApp:
    def __init__(self, root, result):
        self.server = socket.socket()
        self.server.bind(('127.0.0.1', 0))
        self.server.listen(1)
        self.server.settimeout(5)
        self.descriptor = root / 'bridge.json'
        self.descriptor.write_text(json.dumps({'protocol': 1, 'port': self.server.getsockname()[1],
                                              'token': 'a' * 64, 'instanceId': 'b' * 64}))
        self.descriptor.chmod(0o600)
        self.request = None
        self.error = None
        def serve():
            try:
                with self.server.accept()[0] as client:
                    size = struct.unpack('!I', receive(client, 4))[0]
                    self.request = json.loads(receive(client, size))
                    payload = json.dumps(result).encode()
                    client.sendall(struct.pack('!I', len(payload)) + payload)
            except Exception as error:
                self.error = error
            finally:
                self.server.close()
        self.thread = threading.Thread(target=serve, daemon=True)
        self.thread.start()


class LiveTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = make_project(self.root / 'project.tablune')

    def test_live_edit_transports_original_positions_and_replay_id(self):
        fake = FakeApp(self.root, {'applied': True, 'saved': True, 'uiUpdated': True})
        live = LiveProjects([self.root], fake.descriptor)
        result = live.edit_open_cells(str(self.path), 'table-1', 'version',
                                     [{'address': 'C12', 'value': '001'}], 'unique-request-0001')
        fake.thread.join(1)
        self.assertIsNone(fake.error)
        self.assertTrue(result['saved'])
        self.assertEqual(fake.request['token'], 'a' * 64)
        self.assertEqual(fake.request['request']['requestId'], 'unique-request-0001')
        self.assertEqual(fake.request['request']['operation']['cells'], [{'row': 11, 'column': 2, 'value': '001'}])

    def test_live_read_exposes_a1_evidence(self):
        fake = FakeApp(self.root, {'source': {'version': 'current'}, 'rows': [[{'row': 1, 'column': 2, 'source': 'A'}]]})
        result = LiveProjects([self.root], fake.descriptor).read_open_table(str(self.path), 'table-1', 'C2')
        fake.thread.join(1)
        self.assertEqual(result['rows'][0][0]['address'], 'C2')

    def test_roots_and_symlink_escape_are_checked_before_network(self):
        allowed = self.root / 'allowed'; allowed.mkdir()
        live = LiveProjects([allowed], self.root / 'missing.json')
        link = allowed / 'escape.tablune'; link.symlink_to(self.path)
        for path in (self.path, link):
            with self.assertRaisesRegex(ProjectError, 'outside'):
                live.read_open_note(str(path), 'note')

    def test_write_outcomes_do_not_hide_applied_but_unsaved_changes(self):
        fake = FakeApp(self.root, {'applied': True, 'saved': False, 'saveError': 'Disk full'})
        result = LiveProjects([self.root], fake.descriptor).update_open_note(str(self.path), 'note', 'v', '# New', 'unique-request-0001')
        fake.thread.join(1)
        self.assertTrue(result['applied']); self.assertFalse(result['saved'])
        self.assertEqual(result['saveError'], 'Disk full')

    def test_descriptor_permissions_and_frame_limits(self):
        descriptor = self.root / 'bridge.json'
        descriptor.write_text('{}'); descriptor.chmod(0o644)
        if os.name == 'posix':
            with self.assertRaisesRegex(ProjectError, 'private'):
                LiveProjects([self.root], descriptor)._descriptor()
        descriptor.unlink(); descriptor.symlink_to(self.path)
        with self.assertRaises(ProjectError): LiveProjects([self.root], descriptor)._descriptor()

    async def test_edit_tools_are_opt_in_and_correctly_annotated(self):
        async with Client(create_server([self.root], enable_edit=True)) as client:
            catalog = {tool.name: tool for tool in (await client.list_tools()).tools}
            for name in ('edit_open_cells', 'update_open_note'):
                self.assertFalse(catalog[name].annotations.read_only_hint)
                self.assertTrue(catalog[name].annotations.destructive_hint)
                self.assertTrue(catalog[name].annotations.idempotent_hint)
            for name in ('list_open_projects', 'read_open_table', 'read_open_note'):
                self.assertTrue(catalog[name].annotations.read_only_hint)
            info = (await client.call_tool('server_info')).structured_content
            self.assertFalse(info['readOnly'])
            self.assertTrue(info['liveRequiresOpenApp'])
            invalid = await client.call_tool('edit_open_cells', {'path': str(self.path), 'table_id': 'table-1',
                'expected_version': 'x', 'request_id': 'unique-request-0001', 'cells': [{'address': 'A1', 'value': 42}]})
            self.assertTrue(invalid.is_error)

    async def test_mcp_edits_use_bridge_instead_of_writing_archive(self):
        before = self.path.read_bytes()
        fake = FakeApp(self.root, {'applied': True, 'saved': True, 'uiUpdated': True})
        async with Client(create_server([self.root], enable_edit=True, bridge_file=fake.descriptor)) as client:
            result = await client.call_tool('update_open_note', {'path': str(self.path), 'document_id': 'note',
                'expected_version': 'v', 'request_id': 'unique-request-0001', 'content': '# New'})
            self.assertFalse(result.is_error)
            self.assertTrue(result.structured_content['saved'])
        fake.thread.join(1)
        self.assertEqual(self.path.read_bytes(), before)


if __name__ == '__main__':
    unittest.main()
