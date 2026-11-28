"""Read-only project queries, independent of the MCP transport."""
from __future__ import annotations

from collections import Counter
from decimal import Decimal, InvalidOperation, localcontext
import json
import math
import re

from .archive import Access, Archive, ProjectError, require
from . import __version__

MAX_OUTPUT = 180_000
NUMBER = re.compile(r'[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?\Z')


def bounded(result):
    require(len(json.dumps(result, ensure_ascii=False).encode('utf-8')) <= MAX_OUTPUT,
            "Result too large. Request a smaller range, page or document chunk.")
    return result


def integer(value, minimum, maximum, name):
    require(type(value) is int and minimum <= value <= maximum,
            f'{name} must be an integer between {minimum} and {maximum}.')
    return value


def column_index(name):
    require(isinstance(name, str) and bool(re.fullmatch('[A-Za-z]{1,4}', name)),
            'Use a column letter such as A, B or AA.')
    index = 0
    for char in name.upper():
        index = index * 26 + ord(char) - 64
    require(index <= 100_000, 'Column exceeds sheet limits.')
    return index - 1


def column_name(index):
    result = ''
    index += 1
    while index:
        index, remainder = divmod(index - 1, 26)
        result = chr(65 + remainder) + result
    return result


def address(row, column):
    return f'{column_name(column)}{row + 1}'


def parse_range(value):
    require(isinstance(value, str), 'Range must be an A1 address.')
    match = re.fullmatch(r'([A-Za-z]{1,4})([1-9]\d{0,7})(?::([A-Za-z]{1,4})([1-9]\d{0,7}))?', value)
    require(match is not None, 'Use an A1 range such as A1:F30.')
    c0, r0, c1, r1 = match.groups()
    left, top = column_index(c0), int(r0) - 1
    right, bottom = column_index(c1 or c0), int(r1 or r0) - 1
    require(top <= bottom < 10_000_000 and left <= right, 'Invalid or reversed range.')
    require((bottom - top + 1) <= 200 and (right - left + 1) <= 50 and
            (bottom - top + 1) * (right - left + 1) <= 2000,
            'Read at most 200 rows, 50 columns and 2,000 cells per call.')
    return top, bottom, left, right


def numeric(text, explicit=False):
    if len(text) > 256 or not NUMBER.fullmatch(text):
        return None
    whole = re.split('[.eE]', text.lstrip('+-'))[0]
    if not explicit and len(whole) > 1 and whole.startswith('0'):
        return None
    try:
        value = Decimal(text)
        if not value.is_finite() or abs(value.as_tuple().exponent) > 1000:
            return None
        return value
    except InvalidOperation:
        return None


def is_literal_number(text, explicit=False):
    """Match Tablune's literal interpretation independently of aggregate limits."""
    if not NUMBER.fullmatch(text):
        return False
    whole = re.split('[.eE]', text.lstrip('+-'))[0]
    if not explicit and len(whole) > 1 and whole.startswith('0'):
        return False
    if any(char in text for char in '.eE'):
        try:
            return math.isfinite(float(text))
        except ValueError:
            return False
    return True


def cell(rows, sheet, row, column):
    raw = rows[row][column] if row < len(rows) and column < len(rows[row]) else ''
    meta = sheet.get('cells', {}).get(f'{row},{column}', {})
    if meta.get('image'):
        return {'raw': raw, 'display': raw, 'kind': 'image', 'image': meta['image'], 'status': 'ready'}
    if meta.get('formula'):
        cached = meta.get('cached')
        status = 'pending' if meta.get('pending') else ('unavailable' if cached is None else
                                                      'error' if cached.get('error') else 'ready')
        return {'raw': raw, 'formula': raw, 'display': cached.get('display') if cached else None,
                'kind': (cached.get('value') or {}).get('kind', 'unknown') if cached else 'unknown',
                'value': cached.get('value') if cached else None,
                'error': cached.get('error') if cached else None, 'status': status}
    text = raw[1:] if meta.get('escaped') and raw.startswith("'") else raw
    kind = meta.get('cellType', 'auto')
    if not text:
        value_kind = 'blank'
    elif meta.get('escaped') or kind == 'text':
        value_kind = 'text'
    elif text in ('True', 'False') and kind in ('auto', 'boolean'):
        value_kind = 'boolean'
    elif kind == 'boolean':
        return {'raw': raw, 'display': '#VALUE!', 'kind': 'unknown', 'status': 'error'}
    elif is_literal_number(text, explicit=kind == 'number'):
        value_kind = 'decimal' if any(char in text for char in '.eE') else 'integer'
    elif kind == 'number':
        return {'raw': raw, 'display': '#VALUE!', 'kind': 'unknown', 'status': 'error'}
    else:
        value_kind = 'text'
    return {'raw': raw, 'display': text, 'kind': value_kind,
            'value': {'kind': value_kind, 'text': text}, 'status': 'ready'}


def snippet(text, query, length=300):
    at = text.casefold().find(query.casefold())
    start = max(0, at - 70)
    return {'text': text[start:start + length], 'truncated': len(text) > length}


class Projects:
    def __init__(self, roots):
        self.access = Access(roots)

    def server_info(self):
        return {'name': 'Tablune Sheets', 'connectorVersion': __version__, 'readOnly': True,
                'roots': [str(p) for p in self.access.roots], 'supportedFormats': list(range(1, 11)),
                'source': 'saved_file', 'includesUnsavedChanges': False,
                'calculatesFormulas': False, 'executesScripts': False,
                'limits': {'archiveMiB': 128, 'entryMiB': 64, 'tableCells': 2_000_000,
                           'rangeCells': 2000, 'responseBytes': MAX_OUTPUT},
                'note': 'Save in Tablune before querying. Formula results are saved caches; '
                        'pending, missing and error results are excluded from numeric statistics.'}

    def list_projects(self, offset=0, limit=30):
        integer(offset, 0, 50_000, 'offset')
        integer(limit, 1, 100, 'limit')
        paths, errors = self.access.discover()
        results = []
        for path in paths[offset:offset + limit]:
            try:
                with Archive(self.access, str(path)) as archive:
                    results.append({**archive.source(), 'counts': {
                        key: len(archive.manifest.get(key, []))
                        for key in ('tables', 'markdown', 'scripts', 'canvases', 'notebooks')}})
            except ProjectError as error:
                results.append({'path': str(path), 'error': str(error)})
        return bounded({'projects': results, 'totalFiles': len(paths),
                        'nextOffset': offset + limit if offset + limit < len(paths) else None,
                        'discoveryErrors': errors[:100], 'discoveryErrorCount': len(errors)})

    @staticmethod
    def folder_path(manifest, item_id):
        organization = manifest.get('organization') or {}
        folders = {f['id']: f for f in organization.get('folders', [])}
        current = organization.get('itemFolders', {}).get(item_id)
        names, seen = [], set()
        while current:
            require(current not in seen and len(seen) < 64 and current in folders,
                    'Invalid project folder hierarchy.')
            seen.add(current)
            folder = folders[current]
            names.append(folder['name'])
            current = folder.get('parentId')
        return '/'.join(reversed(names))

    def inspect_project(self, path, offset=0, limit=20, expected_snapshot=None):
        integer(offset, 0, 20_000, 'offset')
        integer(limit, 1, 50, 'limit')
        with Archive(self.access, path, expected_snapshot) as a:
            all_items = [(kind, record) for kind in ('tables', 'markdown', 'scripts', 'canvases', 'notebooks')
                         for record in a.manifest.get(kind, [])]
            items = []
            for kind, record in all_items[offset:offset + limit]:
                item = {'kind': {'tables': 'table', 'scripts': 'script', 'canvases': 'canvas', 'notebooks': 'notebook'}.get(kind, kind),
                        'id': record['id'], 'name': record['name'],
                        'folder': self.folder_path(a.manifest, record['id'])}
                if kind == 'tables':
                    _, rows, sheet = a.table(record['id'])
                    formulas = [m for m in sheet.get('cells', {}).values() if m.get('formula')]
                    item.update({'storedRows': len(rows), 'storedColumns': max(map(len, rows), default=0),
                                 'headerEnabled': bool(record.get('headerEnabled', False)),
                                 'formulas': len(formulas),
                                 'pendingFormulas': sum(bool(m.get('pending')) for m in formulas),
                                 'uncachedFormulas': sum(m.get('cached') is None for m in formulas),
                                 'formulaErrors': sum(bool((m.get('cached') or {}).get('error')) for m in formulas)})
                    a.tables.clear()
                items.append(item)
            return bounded({'source': a.source(), 'items': items, 'totalItems': len(all_items),
                            'nextOffset': offset + limit if offset + limit < len(all_items) else None,
                            'imageAssets': len(a.manifest.get('assets', {})),
                            'functionsAvailable': a.manifest['version'] >= 2,
                            'functionsDocumentId': 'functions'})

    def read_table(self, path, table_id, cell_range='A1:T50', expected_snapshot=None):
        top, bottom, left, right = parse_range(cell_range)
        with Archive(self.access, path, expected_snapshot) as a:
            record, rows, sheet = a.table(table_id)
            result = []
            for row in range(top, bottom + 1):
                result.append({'row': row + 1, 'cells': [
                    {'address': address(row, column), **cell(rows, sheet, row, column)}
                    for column in range(left, right + 1)]})
            merges = []
            for merge in sheet.get('merges', []):
                if (merge['endRow'] >= top and merge['startRow'] <= bottom and
                        merge['endColumn'] >= left and merge['startColumn'] <= right):
                    merges.append(merge)
            return bounded({'source': a.source(), 'tableId': table_id, 'tableName': record['name'],
                            'range': cell_range.upper(), 'coordinateSystem': 'A1, original stored order',
                            'storedRows': len(rows), 'storedColumns': max(map(len, rows), default=0),
                            'headerEnabled': bool(record.get('headerEnabled', False)),
                            'rows': result, 'mergedRanges': merges})

    def read_document(self, path, document_id, kind='markdown', offset=0, limit=12000, expected_snapshot=None):
        integer(offset, 0, (32 if kind == 'notebook' else 16) * 1024 * 1024, 'offset')
        integer(limit, 1, 20_000, 'limit')
        with Archive(self.access, path, expected_snapshot) as a:
            record, content, language = a.document(kind, document_id)
            return bounded({'source': a.source(), 'documentId': document_id, 'name': record['name'],
                            'kind': kind, 'language': language, 'offset': offset,
                            'offsetUnit': 'Unicode code points', 'totalCharacters': len(content),
                            'content': content[offset:offset + limit],
                            'nextOffset': offset + limit if offset + limit < len(content) else None})

    def search_project(self, path, query, offset=0, limit=30, expected_snapshot=None):
        require(isinstance(query, str) and 1 <= len(query) <= 200, 'Query must contain 1–200 characters.')
        integer(offset, 0, 100_000, 'offset')
        integer(limit, 1, 100, 'limit')
        needle = query.casefold()
        with Archive(self.access, path, expected_snapshot) as a:
            def hits():
                for record in a.manifest.get('tables', []):
                    _, rows, sheet = a.table(record['id'])
                    for r, row in enumerate(rows):
                        for c, raw in enumerate(row):
                            info = cell(rows, sheet, r, c)
                            display = info.get('display') or ''
                            if needle in raw.casefold() or needle in display.casefold():
                                yield {'kind': 'table', 'itemId': record['id'], 'name': record['name'],
                                       'address': address(r, c), 'status': info['status'],
                                       'matchField': 'raw' if needle in raw.casefold() else 'display',
                                       **snippet(raw if needle in raw.casefold() else display, query)}
                    # Release large tables before inspecting the next archive entry.
                    a.tables.clear()
                for kind, key in (('markdown', 'markdown'), ('script', 'scripts')):
                    for record in a.manifest.get(key, []):
                        _, content, _ = a.document(kind, record['id'])
                        for line_no, line in enumerate(content.splitlines(), 1):
                            if needle in line.casefold():
                                yield {'kind': kind, 'itemId': record['id'], 'name': record['name'],
                                       'line': line_no, **snippet(line, query)}
            matches, count, more = [], 0, False
            for hit in hits():
                if count >= offset + limit:
                    more = True
                    break
                if count >= offset:
                    matches.append(hit)
                count += 1
            return bounded({'source': a.source(), 'matches': matches,
                            'nextOffset': offset + limit if more else None,
                            'scope': ['table source and cached display', 'Markdown', 'Python scripts'],
                            'excluded': ['images', 'canvases', 'notebooks', 'Functions'],
                            'note': 'Literal case-insensitive search; no code is executed.'})

    def profile_table(self, path, table_id, columns=None, start_row=None, end_row=None, expected_snapshot=None):
        with Archive(self.access, path, expected_snapshot) as a:
            record, rows, sheet = a.table(table_id)
            width = max(map(len, rows), default=0)
            require(columns is None or (isinstance(columns, list) and 1 <= len(columns) <= 20),
                    'Choose 1–20 column letters.')
            indices = list(dict.fromkeys(column_index(c) for c in columns)) if columns else list(range(min(width, 10)))
            require(all(c < width for c in indices), 'Profile column is outside stored data.')
            first = start_row if start_row is not None else (2 if rows and record.get('headerEnabled') else 1)
            last = end_row if end_row is not None else len(rows)
            integer(first, 1, 10_000_000, 'start_row')
            integer(last, 0, len(rows), 'end_row')
            require(first <= last + 1, 'Invalid row interval.')
            require(max(0, last - first + 1) * len(indices) <= 2_000_000,
                    'Profile exceeds 2,000,000 cells. Choose fewer columns or a smaller row interval.')
            profiles = []
            for c in indices:
                counts = Counter()
                values = Counter()
                distinct_limited = False
                total, lo, hi = Decimal(0), None, None
                with localcontext() as ctx:
                    ctx.prec = 4096
                    for r in range(first - 1, last):
                        info = cell(rows, sheet, r, c)
                        if info['status'] != 'ready':
                            counts[info['status']] += 1
                            continue
                        text = info.get('display') or ''
                        if not text:
                            counts['blank'] += 1
                            continue
                        counts['nonBlank'] += 1
                        if len(text) <= 2000 and (text in values or len(values) < 10_000):
                            values[text] += 1
                        else:
                            distinct_limited = True
                        value = info.get('value') or {}
                        number = numeric(value.get('text', ''), explicit=True) if info['kind'] in ('integer', 'decimal') else None
                        if number is not None:
                            counts['numeric'] += 1
                            total += number
                            lo = number if lo is None else min(lo, number)
                            hi = number if hi is None else max(hi, number)
                        else:
                            counts['nonNumeric'] += 1
                            if info['kind'] in ('integer', 'decimal'):
                                counts['numericOutsideLimits'] += 1
                    ctx.prec = 28
                    mean = str(total / counts['numeric']) if counts['numeric'] else None
                profiles.append({'column': column_name(c),
                                 'header': rows[0][c] if record.get('headerEnabled') and rows and c < len(rows[0]) else None,
                                 'counts': {k: counts[k] for k in ('blank', 'nonBlank', 'numeric', 'nonNumeric', 'numericOutsideLimits', 'pending', 'unavailable', 'error')},
                                 'numeric': {'sum': str(total) if counts['numeric'] else None,
                                             'min': str(lo) if lo is not None else None,
                                             'max': str(hi) if hi is not None else None,
                                             'mean': mean},
                                 'distinctTracked': len(values), 'frequenciesComplete': not distinct_limited,
                                 'topValues': [{'value': value, 'count': count} for value, count in values.most_common(10)]})
            return bounded({'source': a.source(), 'tableId': table_id, 'tableName': record['name'],
                            'startRow': first, 'endRow': last, 'rowsAnalyzed': max(0, last - first + 1),
                            'columns': profiles, 'storedColumnCount': width,
                            'omittedColumnCount': width - len(indices),
                            'numericPolicy': 'Exact decimal sums; mean rounded to 28 significant digits. '
                            'No currency/locale guessing. Text-typed cells and leading-zero IDs stay text. '
                            'Pending, missing and error formula results are excluded. '
                            'Numbers above 256 characters or exponent magnitude 1000 are not aggregated.'})
