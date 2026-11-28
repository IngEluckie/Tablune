// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import CsvGrid from "./CsvGrid";
import { getGridWindow, getSheetCell } from "./ipc";
import type { CellInfo, DocumentSummary, GridWindow } from "./types";

vi.mock("./ipc", () => ({ getGridWindow: vi.fn(), getSheetCell: vi.fn() }));
const summary: DocumentSummary = {
  documentId: 1, path: null, displayName: "Finanzas", delimiter: ",", lineEnding: "lf",
  revision: 0, viewRevision: 0, dirty: false, rowCount: 12, columnCount: 8, visibleRowCount: 12,
  headerEnabled: false, headerSuggested: false, headerNames: [], headerValues: [],
  canUndo: false, canRedo: false, filtersActive: false, sortCount: 0,
};
const info = (row: number, column: number, source = ""): CellInfo => ({ row, column, source, display: source, formula: false, cellType: "auto", pending: false, error: null });
beforeEach(() => {
  vi.clearAllMocks();
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.mocked(getGridWindow).mockImplementation(async (documentId, rowStart, _rows, columnStart) => ({ documentId, revision: 0, viewRevision: 0, rowStart, columnStart, rows: [] }));
  vi.mocked(getSheetCell).mockImplementation(async (_id, row, column) => info(row, column));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function mount(document: DocumentSummary, focus = { row: 12, column: 2 }) {
  const onApplyEdit = vi.fn().mockResolvedValue(undefined), onSelectionChange = vi.fn(), onError = vi.fn();
  const rendered = render(<CsvGrid summary={document} theme="light" initialSelection={{ anchor: focus, focus, mode: "cells" }}
    onApplyEdit={onApplyEdit} onSelectionChange={onSelectionChange} onError={onError} onHeaderSort={vi.fn()} />);
  const viewport = rendered.container.querySelector(".grid-viewport") as HTMLDivElement;
  return { ...rendered, viewport, onApplyEdit, onSelectionChange, onError };
}

it.each([
  [false, false, 0, 12], [true, false, 0, 12],
  [false, false, 1, 12], [true, false, 1, 12],
  [false, true, 0, 6], [true, true, 0, 6],
  [false, true, 1, 6], [true, true, 1, 6],
] as const)("types immediately after row 12 (project: %s, filtered: %s, sorts: %s)", async (project, filtersActive, sortCount, visibleRowCount) => {
  const { viewport, onApplyEdit, onSelectionChange, onError } = mount({ ...summary, projectId: project ? 2 : undefined, filtersActive, sortCount, visibleRowCount });
  viewport.focus();
  fireEvent.keyDown(viewport, { key: "a" });
  let editor = screen.getByLabelText("Edit cell"); // No IPC wait before subsequent keystrokes.
  fireEvent.change(editor, { target: { value: "Fila 13" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  fireEvent.keyDown(viewport, { key: "b" });
  editor = screen.getByLabelText("Edit cell");
  fireEvent.change(editor, { target: { value: "Fila 14" } });
  fireEvent.keyDown(editor, { key: "Tab" });
  const firstSource = 12 + 12 - visibleRowCount;
  await waitFor(() => expect(onApplyEdit.mock.calls).toEqual([
    [{ kind: project ? "setSheetCells" : "setCells", cells: [{ row: firstSource, column: 2, value: "Fila 13" }] }],
    [{ kind: project ? "setSheetCells" : "setCells", cells: [{ row: firstSource + 1, column: 2, value: "Fila 14" }] }],
  ]));
  expect(onSelectionChange).toHaveBeenLastCalledWith({ anchor: { row: 13, column: 3 }, focus: { row: 13, column: 3 }, mode: "cells" });
  expect(document.activeElement).toBe(viewport);
  expect(onError).not.toHaveBeenCalled();
});

it("appends after hidden CSV data and its header when a filter shows no rows", async () => {
  const { viewport, onApplyEdit } = mount({ ...summary, rowCount: 13, visibleRowCount: 0, headerEnabled: true, filtersActive: true }, { row: 0, column: 0 });
  fireEvent.keyDown(viewport, { key: "N" });
  fireEvent.keyDown(screen.getByLabelText("Edit cell"), { key: "Enter" });
  await waitFor(() => expect(onApplyEdit).toHaveBeenCalledExactlyOnceWith({ kind: "setCells", cells: [{ row: 13, column: 0, value: "N" }] }));
});

it.each(["F2", "double-click"])("opens a new row in a sorted and filtered sheet using %s", async method => {
  const { viewport, onApplyEdit } = mount({ ...summary, projectId: 2, filtersActive: true, sortCount: 1, visibleRowCount: 6 });
  if (method === "F2") fireEvent.keyDown(viewport, { key: "F2" });
  else fireEvent.doubleClick(viewport, { button: 0, clientX: 400, clientY: 378 });
  const editor = await screen.findByLabelText("Edit cell");
  fireEvent.change(editor, { target: { value: "Nueva fila" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  await waitFor(() => expect(onApplyEdit).toHaveBeenCalledExactlyOnceWith({ kind: "setSheetCells", cells: [{ row: 18, column: 2, value: "Nueva fila" }] }));
});

it("uses the selected blank row in the formula bar while the previous cell information is stale", async () => {
  let finish!: (cell: CellInfo) => void;
  const pending = new Promise<CellInfo>(resolve => { finish = resolve; });
  vi.mocked(getSheetCell).mockImplementation(async (_id, row, column) => row === 12 ? pending : info(row, column, "Original"));
  const { viewport, onApplyEdit } = mount({ ...summary, projectId: 2 }, { row: 0, column: 0 });
  const bar = screen.getByRole("combobox", { name: "Formula bar" });
  await waitFor(() => expect(bar).toHaveProperty("value", "Original"));
  fireEvent.pointerDown(viewport, { button: 0, clientX: 400, clientY: 378 });
  fireEvent.focus(bar);
  expect(bar).toHaveProperty("value", "");
  fireEvent.change(bar, { target: { value: "C13 nuevo" } });
  fireEvent.keyDown(bar, { key: "Enter" });
  await waitFor(() => expect(onApplyEdit).toHaveBeenCalledExactlyOnceWith({ kind: "setSheetCells", cells: [{ row: 12, column: 2, value: "C13 nuevo" }] }));
  await act(async () => { finish(info(12, 2)); });
});

it("keeps adding editable space when input passes the first hundred rows", async () => {
  const { viewport, onApplyEdit, onSelectionChange } = mount({ ...summary, rowCount: 100, visibleRowCount: 100 }, { row: 99, column: 0 });
  fireEvent.keyDown(viewport, { key: "a" });
  fireEvent.keyDown(screen.getByLabelText("Edit cell"), { key: "Enter" });
  fireEvent.keyDown(viewport, { key: "b" });
  fireEvent.keyDown(screen.getByLabelText("Edit cell"), { key: "Enter" });
  fireEvent.keyDown(viewport, { key: "c" });
  expect(screen.getByLabelText("Edit cell")).toHaveProperty("value", "c");
  expect(onSelectionChange).toHaveBeenLastCalledWith({ anchor: { row: 101, column: 0 }, focus: { row: 101, column: 0 }, mode: "cells" });
  await waitFor(() => expect(onApplyEdit).toHaveBeenCalledTimes(2));
  expect(onApplyEdit.mock.calls[1][0]).toMatchObject({ cells: [{ row: 100, column: 0, value: "b" }] });
});

it("waits for current row coordinates after an explicit resort instead of editing a cached row", async () => {
  let finish!: (window: GridWindow) => void;
  const pending = new Promise<GridWindow>(resolve => { finish = resolve; });
  let resorted = false;
  const window = (sourceRow: number, viewRevision: number): GridWindow => ({
    documentId: 1, revision: 0, viewRevision, rowStart: 0, columnStart: 0,
    rows: [{ viewIndex: 0, sourceRow, rowId: sourceRow + 1, cells: [`Física ${sourceRow}`] }],
  });
  vi.mocked(getGridWindow).mockImplementation(async () => resorted ? pending : window(11, 0));
  vi.mocked(getSheetCell).mockImplementation(async (_id, row, column) => info(row, column, `Física ${row}`));
  const props = { theme: "light" as const, onApplyEdit: vi.fn().mockResolvedValue(undefined), onSelectionChange: vi.fn(), onError: vi.fn(), onHeaderSort: vi.fn() };
  const view = render(<CsvGrid {...props} summary={{ ...summary, projectId: 2, sortCount: 1 }} />);
  const bar = screen.getByRole("combobox", { name: "Formula bar" });
  await waitFor(() => expect(bar).toHaveProperty("value", "Física 11"));
  resorted = true;
  view.rerender(<CsvGrid {...props} summary={{ ...summary, projectId: 2, sortCount: 1, viewRevision: 1 }} />);
  expect(bar).toHaveProperty("disabled", true);
  expect(bar).toHaveProperty("value", "");
  await act(async () => { finish(window(0, 1)); });
  await waitFor(() => expect(bar).toHaveProperty("value", "Física 0"));
  fireEvent.focus(bar);
  fireEvent.change(bar, { target: { value: "Fila correcta" } });
  fireEvent.keyDown(bar, { key: "Enter" });
  await waitFor(() => expect(props.onApplyEdit).toHaveBeenCalledExactlyOnceWith({ kind: "setSheetCells", cells: [{ row: 0, column: 0, value: "Fila correcta" }] }));
});
