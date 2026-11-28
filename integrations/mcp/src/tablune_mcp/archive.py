"""Bounded, read-only decoder for Tablune archive formats 1 through 9.

This reader deliberately does not depend on Tauri and never extracts ZIP entries.
The desktop's project_archive.rs remains authoritative for writing and migration.
"""
from __future__ import annotations

from contextlib import ExitStack
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import zipfile

MAX_ARCHIVE = 128 * 1024 * 1024
MAX_ENTRY = 64 * 1024 * 1024
MAX_MANIFEST = 4 * 1024 * 1024
MAX_ENTRIES = 20_000
MAX_CELLS = 2_000_000
ID = re.compile(r"[A-Za-z0-9-]{1,120}\Z")


class ProjectError(ValueError):
    """Actionable error safe to return to an MCP caller."""


def require(condition, message):
    if not condition:
        raise ProjectError(message)


def object_value(value, label):
    require(isinstance(value, dict), f"Invalid {label}: expected an object.")
    return value


def identifier(value):
    require(isinstance(value, str) and ID.fullmatch(value), "Invalid project/item identifier.")
    return value


def no_duplicates(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "Duplicate JSON key in project.")
        result[key] = value
    return result


def reject_constant(value):
    raise ProjectError(f"Non-finite JSON value: {value}.")


class Access:
    """Only explicitly configured directories or individual .tablune files."""

    def __init__(self, roots):
        require(bool(roots), "Configure at least one --root directory or .tablune file.")
        self.roots = tuple(dict.fromkeys(Path(p).expanduser().resolve(strict=True) for p in roots))
        for root in self.roots:
            require(root.is_dir() or (root.is_file() and root.suffix.lower() == ".tablune"),
                    "Each root must be a directory or a .tablune file.")

    def permits(self, path):
        return any(path == root or (root.is_dir() and root in path.parents) for root in self.roots)

    def resolve(self, path):
        candidate = Path(path).expanduser()
        require(candidate.is_absolute(), "Use an absolute project path returned by list_projects.")
        try:
            candidate = candidate.resolve(strict=True)
        except (OSError, RuntimeError) as error:
            raise ProjectError("Project does not exist or is inaccessible.") from error
        require(self.permits(candidate), "Project is outside the configured roots.")
        require(candidate.suffix.lower() == ".tablune" and candidate.is_file(),
                "Only regular .tablune files can be read.")
        return candidate

    def discover(self):
        # No symlink directories; resolved file targets must still be authorized.
        paths, errors, visited = set(), [], 0
        for root in self.roots:
            if root.is_file():
                paths.add(self.resolve(str(root)))
                continue
            def onerror(error):
                errors.append({"path": error.filename, "error": "Directory could not be read."})
            for base, dirs, files in os.walk(root, followlinks=False, onerror=onerror):
                dirs[:] = sorted(d for d in dirs if not d.startswith('.') and
                                 d not in {'node_modules', 'target', '__pycache__'} and
                                 not Path(base, d).is_symlink())
                visited += 1 + len(files)
                require(visited <= 50_000, "Discovery limit reached. Configure a narrower --root.")
                for name in sorted(files):
                    if not name.lower().endswith('.tablune'):
                        continue
                    try:
                        paths.add(self.resolve(str(Path(base, name))))
                    except ProjectError as error:
                        errors.append({"path": str(Path(base, name)), "error": str(error)})
        return sorted(paths), errors


class Archive:
    def __init__(self, access, path, expected_snapshot=None):
        self.access = access
        self.path = access.resolve(path)
        self.expected_snapshot = expected_snapshot
        self.stack = ExitStack()
        self.tables = {}

    def __enter__(self):
        try:
            # O_NOFOLLOW rejects a final symlink swapped in after resolution.
            flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
            fd = os.open(self.path, flags)
            self.file = self.stack.enter_context(os.fdopen(fd, 'rb'))
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode), "Project must be a regular file.")
            require(info.st_size <= MAX_ARCHIVE, "Project exceeds the 128 MiB connector limit.")
            # Recheck containment after opening, including a swapped parent symlink.
            require(self.access.resolve(str(self.path)) == self.path,
                    "Project path changed while opening it. Retry.")
            self.stamp = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
            digest = hashlib.sha256()
            while chunk := self.file.read(1024 * 1024):
                digest.update(chunk)
            self.snapshot = digest.hexdigest()
            require(not self.expected_snapshot or self.snapshot == self.expected_snapshot,
                    "Project changed since the previous query. Inspect it again and use its new snapshot.")
            self.file.seek(0)
            self.zip = self.stack.enter_context(zipfile.ZipFile(self.file))
            entries = self.zip.infolist()
            require(len(entries) <= MAX_ENTRIES, "Too many archive entries.")
            names = set()
            total = 0
            for entry in entries:
                path = PurePosixPath(entry.filename)
                require(entry.filename not in names, "Duplicate ZIP entry.")
                require(not path.is_absolute() and '..' not in path.parts and
                        '\\' not in entry.filename and '\0' not in entry.filename,
                        "Unsafe ZIP entry name.")
                require(not stat.S_ISLNK(entry.external_attr >> 16) and not entry.flag_bits & 1,
                        "Symlink or encrypted ZIP entry is unsupported.")
                names.add(entry.filename)
                total += entry.file_size
                require(entry.file_size <= MAX_ENTRY and total <= MAX_ARCHIVE,
                        "Uncompressed project exceeds connector limits (64 MiB/entry, 128 MiB total).")
            self.manifest = object_value(self.json('manifest.json', MAX_MANIFEST), 'manifest')
            version = self.manifest.get('version')
            require(type(version) is int and 1 <= version <= 10,
                    "Unsupported .tablune format. This connector reads versions 1–10.")
            identifier(self.manifest.get('id'))
            require(isinstance(self.manifest.get('name'), str), "Missing project name.")
            ids = {self.manifest['id']}
            for kind in ('tables', 'markdown', 'scripts', 'canvases', 'notebooks'):
                records = self.manifest.get(kind, [])
                require(isinstance(records, list), f"Invalid {kind} inventory.")
                for record in records:
                    object_value(record, kind)
                    item_id = identifier(record.get('id'))
                    require(item_id not in ids, "Duplicate item identifier.")
                    ids.add(item_id)
                    require(isinstance(record.get('name'), str), "Missing item name.")
            self.check_unchanged()
            return self
        except Exception as error:
            self.stack.close()
            if isinstance(error, ProjectError):
                raise
            raise ProjectError("Unable to read project: damaged, incomplete or inaccessible archive.") from error

    def __exit__(self, kind, error, traceback):
        try:
            if kind is None:
                self.check_unchanged()
        finally:
            self.stack.close()

    def check_unchanged(self):
        s = os.fstat(self.file.fileno())
        # Atomic replacement may unlink this descriptor's old inode and change
        # ctime without changing its bytes. It remains a valid saved snapshot.
        require((s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns) == self.stamp[:4],
                "Project was modified during reading. Retry after saving completes.")

    def source(self):
        return {"path": str(self.path), "projectId": self.manifest['id'],
                "projectName": self.manifest['name'], "formatVersion": self.manifest['version'],
                "snapshot": self.snapshot,
                "savedAt": datetime.fromtimestamp(self.stamp[3] / 1e9, timezone.utc).isoformat(),
                "source": "saved_file", "includesUnsavedChanges": False}

    def read(self, name, limit=MAX_ENTRY):
        try:
            info = self.zip.getinfo(name)
            require(info.file_size <= limit, f"Entry exceeds read limit: {name}.")
            with self.zip.open(info) as stream:
                data = stream.read(limit + 1)
            require(len(data) <= limit, "Entry exceeds read limit.")
            return data.decode('utf-8')
        except (KeyError, OSError, UnicodeError, zipfile.BadZipFile, RuntimeError) as error:
            raise ProjectError(f"Missing or invalid archive entry: {name}.") from error

    def json(self, name, limit=MAX_ENTRY):
        try:
            return json.loads(self.read(name, limit), object_pairs_hook=no_duplicates,
                              parse_constant=reject_constant)
        except (ValueError, RecursionError) as error:
            raise ProjectError(f"Invalid JSON entry: {name}.") from error

    def record(self, kind, item_id):
        identifier(item_id)
        for record in self.manifest.get(kind, []):
            if record['id'] == item_id:
                return record
        raise ProjectError(f"Unknown {kind} item. Use inspect_project to obtain its ID.")

    def table(self, table_id):
        record = self.record('tables', table_id)
        if table_id in self.tables:
            return self.tables[table_id]
        data = self.json(f'tables/{table_id}.json')
        if self.manifest['version'] == 1:
            rows, sheet = data, {}
        else:
            data = object_value(data, 'table')
            rows, sheet = data.get('rows'), object_value(data.get('sheet', {}), 'sheet')
        require(isinstance(rows, list), "Invalid table rows.")
        count = 0
        for row in rows:
            require(isinstance(row, list) and all(isinstance(v, str) for v in row),
                    "Table cells must be strings.")
            require(len(row) <= 100_000, "Table exceeds sheet column limits.")
            count += len(row)
            require(count <= MAX_CELLS, "Table exceeds the 2,000,000-cell connector limit.")
        cells = object_value(sheet.get('cells', {}), 'cell metadata')
        for key, meta in cells.items():
            require(bool(re.fullmatch(r'\d{1,8},\d{1,6}', key)), "Invalid cell coordinate.")
            r, c = map(int, key.split(','))
            require(r < 10_000_000 and c < 100_000, "Cell coordinate exceeds sheet limits.")
            object_value(meta, 'cell metadata')
            for flag in ('formula', 'pending', 'escaped'):
                require(flag not in meta or type(meta[flag]) is bool, f"Invalid cell {flag} flag.")
            require(isinstance(meta.get('source', ''), str), "Invalid cell source.")
            require(meta.get('cellType', 'auto') in ('auto', 'text', 'number', 'boolean'),
                    "Invalid cell type.")
            if meta.get('formula') or meta.get('image'):
                require(r < len(rows) and c < len(rows[r]) and rows[r][c] == meta.get('source', ''),
                        "Formula/image source does not match table content.")
            cached = meta.get('cached')
            if cached is not None:
                object_value(cached, 'cached result')
                require(isinstance(cached.get('display', ''), str), "Invalid cached display.")
                if cached.get('value') is not None:
                    value = object_value(cached['value'], 'cached scalar')
                    require(value.get('kind') in ('blank', 'text', 'boolean', 'integer', 'decimal') and
                            isinstance(value.get('text'), str), "Invalid cached scalar.")
                if cached.get('error') is not None:
                    err = object_value(cached['error'], 'calculation error')
                    require(isinstance(err.get('code'), str) and isinstance(err.get('message'), str),
                            "Invalid calculation error.")
        self.tables[table_id] = (record, rows, sheet)
        return self.tables[table_id]

    def document(self, kind, item_id):
        if kind in ('functions_draft', 'functions_applied'):
            require(item_id == 'functions', "Use document_id='functions' for project Functions.")
            part = kind.removeprefix('functions_')
            content = '' if self.manifest['version'] == 1 else self.read(f'functions/{part}.py', 1024 * 1024)
            return {'id': 'functions', 'name': f'Functions ({part})'}, content, 'python'
        directory, extension, mime = {
            'markdown': ('documents', 'md', 'markdown'),
            'script': ('scripts', 'py', 'python'),
            'canvas': ('canvases', 'json', 'json'),
            'notebook': ('notebooks', 'ipynb', 'json'),
        }.get(kind, ('', '', ''))
        require(bool(directory), "Unsupported document kind.")
        record = self.record({'markdown': 'markdown', 'script': 'scripts', 'canvas': 'canvases', 'notebook': 'notebooks'}[kind], item_id)
        return record, self.read(f'{directory}/{item_id}.{extension}', (32 if kind == 'notebook' else 16) * 1024 * 1024), mime
