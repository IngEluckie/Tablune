"""Client for Tablune's authenticated, loopback-only live session bridge."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import socket
import stat
import struct
import sys
import uuid

from .archive import Access, ProjectError, require
from .service import parse_range, bounded

MAX_FRAME = 2 * 1024 * 1024


def default_descriptor():
    if sys.platform == 'darwin':
        base = Path.home() / 'Library' / 'Application Support'
    elif sys.platform == 'win32':
        base = Path(os.environ['LOCALAPPDATA'])
    else:
        base = Path(os.environ.get('XDG_DATA_HOME', Path.home() / '.local' / 'share'))
    return base / 'com.tablune.sheets' / 'mcp-bridge.json'


def receive(sock, length):
    data = bytearray()
    while len(data) < length:
        chunk = sock.recv(length - len(data))
        require(chunk, 'Tablune closed the connection. For an edit, retry with the SAME request_id to recover its result.')
        data.extend(chunk)
    return bytes(data)


class LiveProjects:
    def __init__(self, roots, descriptor=None):
        self.access = Access(roots)
        self.descriptor = Path(descriptor) if descriptor else default_descriptor()

    def _descriptor(self):
        try:
            info = self.descriptor.lstat()
            require(stat.S_ISREG(info.st_mode) and info.st_size <= 4096,
                    'Invalid local bridge descriptor.')
            if os.name == 'posix':
                require(info.st_uid == os.getuid() and not info.st_mode & 0o077,
                        'Bridge credentials must be owned by the current user and private (0600).')
            data = json.loads(self.descriptor.read_text(encoding='utf-8'))
            require(data.get('protocol') == 1 and type(data.get('port')) is int and 0 < data['port'] < 65536,
                    'Unsupported local bridge descriptor.')
            for key in ('token', 'instanceId'):
                require(isinstance(data.get(key), str) and re.fullmatch('[0-9a-f]{64}', data[key]),
                        'Invalid local bridge credential.')
            return data
        except (OSError, ValueError, KeyError) as error:
            if isinstance(error, ProjectError):
                raise
            raise ProjectError('Open a version of Tablune with live MCP editing enabled, then retry.') from error

    def call(self, operation, request_id=None):
        if 'path' in operation:
            operation = {**operation, 'path': str(self.access.resolve(operation['path']))}
        descriptor = self._descriptor()
        request_id = request_id or str(uuid.uuid4())
        require(isinstance(request_id, str) and re.fullmatch('[A-Za-z0-9-]{16,80}', request_id),
                'Use a unique request_id of 16–80 letters, digits or hyphens; reuse it only for identical retries.')
        payload = json.dumps({'token': descriptor['token'], 'request': {
            'requestId': request_id, 'instanceId': descriptor['instanceId'], 'operation': operation,
        }}, ensure_ascii=False).encode('utf-8')
        require(len(payload) <= MAX_FRAME, 'Request exceeds the 2 MiB live bridge limit.')
        try:
            # Never use proxy settings, arbitrary hosts or a URL from a project file.
            with socket.create_connection(('127.0.0.1', descriptor['port']), timeout=3) as sock:
                sock.settimeout(35)
                sock.sendall(struct.pack('!I', len(payload)) + payload)
                size = struct.unpack('!I', receive(sock, 4))[0]
                require(0 < size <= MAX_FRAME, 'Invalid bridge response size.')
                result = json.loads(receive(sock, size))
        except (OSError, ValueError) as error:
            if isinstance(error, ProjectError):
                raise
            raise ProjectError('Cannot reach the open Tablune session. If this was an edit, retry the identical operation with the SAME request_id; its outcome may already be saved.') from error
        require(isinstance(result, dict), 'Invalid bridge response.')
        require('error' not in result, result.get('error', 'Live request failed.'))
        return result

    def list_open_projects(self):
        result = self.call({'kind': 'list'})
        if 'projects' in result:
            result['projects'] = [project for project in result['projects']
                                  if self.access.permits(Path(project['source']['path']).resolve())]
        return bounded(result)

    def read_open_table(self, path, table_id, cell_range='A1:J30'):
        top, bottom, left, right = parse_range(cell_range)
        result = self.call({'kind': 'readTable', 'path': path, 'tableId': table_id,
                            'startRow': top, 'endRow': bottom, 'startColumn': left, 'endColumn': right})
        # The public MCP interface uses A1 throughout; the bridge uses source indexes.
        from .service import address
        for row in result.get('rows', []):
            for cell in row:
                cell['address'] = address(cell['row'], cell['column'])
        result['range'] = cell_range
        result['coordinateSystem'] = 'A1, original stored order; not filtered/sorted display'
        return bounded(result)

    def read_open_note(self, path, document_id, offset=0, limit=12000):
        return bounded(self.call({'kind': 'readNote', 'path': path, 'documentId': document_id,
                                  'offset': offset, 'limit': limit}))

    def edit_open_cells(self, path, table_id, expected_version, cells, request_id):
        require(isinstance(cells, list) and 0 < len(cells) <= 2000, 'Edit 1–2,000 cells per request.')
        edits = []
        for cell in cells:
            require(isinstance(cell, dict) and set(cell) == {'address', 'value'} and isinstance(cell['value'], str),
                    'Each edit must contain only address (A1) and value (text).')
            top, bottom, left, right = parse_range(cell['address'])
            require(top == bottom and left == right, 'Each edit must target one cell.')
            edits.append({'row': top, 'column': left, 'value': cell['value']})
        return self.call({'kind': 'editCells', 'path': path, 'tableId': table_id,
                          'expectedVersion': expected_version, 'cells': edits}, request_id)

    def update_open_note(self, path, document_id, expected_version, content, request_id):
        return self.call({'kind': 'updateNote', 'path': path, 'documentId': document_id,
                          'expectedVersion': expected_version, 'content': content}, request_id)
