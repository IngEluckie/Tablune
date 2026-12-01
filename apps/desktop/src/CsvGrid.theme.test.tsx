// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CsvGrid from "./CsvGrid";
import { getGridWindow } from "./ipc";
import type { DocumentSummary } from "./types";

vi.mock("./ipc", () => ({
  readNativeClipboard: vi.fn(async () => null),
  writeNativeClipboard: vi.fn(async () => false),
  getGridWindow: vi.fn().mockResolvedValue({
    documentId: 1,
    revision: 0,
    viewRevision: 0,
    rowStart: 0,
    columnStart: 0,
    rows: [],
  }),
}));

const summary: DocumentSummary = {
  documentId: 1,
  path: null,
  displayName: "Untitled.csv",
  delimiter: ",",
  lineEnding: "lf",
  revision: 0,
  viewRevision: 0,
  dirty: false,
  rowCount: 0,
  columnCount: 0,
  visibleRowCount: 0,
  headerEnabled: false,
  headerSuggested: false,
  headerNames: [],
  headerValues: [],
  canUndo: false,
  canRedo: false,
  filtersActive: false,
  sortCount: 0,
};

describe("CsvGrid theming", () => {
  const clearRect = vi.fn();
  const fillStyles: string[] = [];
  const strokeStyles: string[] = [];
  const context = {
    setTransform: vi.fn(),
    clearRect,
    fillRect: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn((value: string) => ({ width: value.length * 10 })),
    save: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    restore: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    strokeRect: vi.fn(),
    setLineDash: vi.fn(),
    set fillStyle(value: string) { fillStyles.push(value); },
    get fillStyle() { return fillStyles.at(-1) ?? ""; },
    set strokeStyle(value: string) { strokeStyles.push(value); },
    get strokeStyle() { return strokeStyles.at(-1) ?? ""; },
    lineWidth: 1,
    font: "",
    textBaseline: "alphabetic",
    textAlign: "start",
  };

  beforeEach(() => {
    globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
    vi.mocked(getGridWindow).mockResolvedValue({
      documentId: 1,
      revision: 0,
      viewRevision: 0,
      rowStart: 0,
      columnStart: 0,
      rows: [],
    });
    fillStyles.length = 0;
    strokeStyles.length = 0;
    clearRect.mockClear();
    context.fillText.mockClear();
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => context) as unknown as typeof HTMLCanvasElement.prototype.getContext);
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("redraws the canvas with the dark palette when the theme changes", () => {
    const props = {
      summary,
      onApplyEdit: vi.fn().mockResolvedValue(undefined),
      onSelectionChange: vi.fn(),
      onError: vi.fn(),
      onHeaderSort: vi.fn(),
    };
    const { rerender } = render(<CsvGrid {...props} theme="light" />);
    expect(fillStyles).toContain("#ffffff");

    fillStyles.length = 0;
    strokeStyles.length = 0;
    clearRect.mockClear();
    rerender(<CsvGrid {...props} theme="dark" />);

    expect(clearRect).toHaveBeenCalled();
    expect(fillStyles).toContain("#171c23");
    expect(strokeStyles).toContain("#45c982");
  });

  it("previews a fill from the selection corner and submits one edit on release", async () => {
    const onApplyEdit = vi.fn().mockResolvedValue(undefined);
    const onSelectionChange = vi.fn();
    const { container } = render(<CsvGrid
      summary={summary}
      theme="light"
      onApplyEdit={onApplyEdit}
      onSelectionChange={onSelectionChange}
      onError={vi.fn()}
      onHeaderSort={vi.fn()}
    />);
    const viewport = container.querySelector(".grid-viewport")!;
    const corner = { clientX: 209, clientY: 57 };
    expect(context.fillRect).toHaveBeenCalledWith(204, 52, 8, 8);
    fireEvent.pointerDown(viewport, { ...corner, button: 0 });
    fireEvent.pointerMove(viewport, { clientX: 205, clientY: 128, buttons: 1 });
    expect(context.setLineDash).toHaveBeenCalledWith([4, 3]);
    expect(onApplyEdit).not.toHaveBeenCalled();

    fireEvent.pointerUp(viewport, { clientX: 205, clientY: 128, altKey: true });
    expect(onApplyEdit).toHaveBeenCalledExactlyOnceWith({
      kind: "fillCells", source: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 },
      range: { startRow: 0, endRow: 3, startColumn: 0, endColumn: 0 },
      alternate: true, viewRevision: 0,
    }, { documentId: 1, revision: 0 });
    await waitFor(() => expect(onSelectionChange).toHaveBeenCalledExactlyOnceWith({
      anchor: { row: 0, column: 0 }, focus: { row: 3, column: 0 }, mode: "cells",
    }));
  });

  it("cancels a fill on Escape and ignores the subsequent release", () => {
    const onApplyEdit = vi.fn().mockResolvedValue(undefined);
    const onSelectionChange = vi.fn();
    const { container } = render(<CsvGrid
      summary={summary} theme="light" onApplyEdit={onApplyEdit} onSelectionChange={onSelectionChange}
      onError={vi.fn()} onHeaderSort={vi.fn()}
    />);
    const viewport = container.querySelector(".grid-viewport")!;
    fireEvent.pointerDown(viewport, { clientX: 209, clientY: 57, button: 0 });
    fireEvent.pointerMove(viewport, { clientX: 420, clientY: 57, buttons: 1 });
    fireEvent.keyDown(viewport, { key: "Escape" });
    fireEvent.pointerUp(viewport, { clientX: 420, clientY: 57 });
    expect(onApplyEdit).not.toHaveBeenCalled();
    expect(onSelectionChange).not.toHaveBeenCalled();
  });

  it("ignores a grid response belonging to another document", async () => {
    vi.mocked(getGridWindow).mockResolvedValue({
      documentId: 99,
      revision: 0,
      viewRevision: 0,
      rowStart: 0,
      columnStart: 0,
      rows: [{ viewIndex: 0, sourceRow: 0, rowId: 1, cells: ["stale value"] }],
    });
    render(<CsvGrid
      summary={summary}
      theme="light"
      onApplyEdit={vi.fn().mockResolvedValue(undefined)}
      onSelectionChange={vi.fn()}
      onError={vi.fn()}
      onHeaderSort={vi.fn()}
    />);

    await waitFor(() => expect(getGridWindow).toHaveBeenCalled());
    expect(context.fillText).not.toHaveBeenCalledWith("stale value", expect.any(Number), expect.any(Number));
  });

  it("restores and reports the document viewport", async () => {
    const onViewportChange = vi.fn();
    const { container } = render(<CsvGrid
      summary={summary}
      theme="light"
      initialViewport={{ scrollTop: 140, scrollLeft: 75 }}
      onViewportChange={onViewportChange}
      onApplyEdit={vi.fn().mockResolvedValue(undefined)}
      onSelectionChange={vi.fn()}
      onError={vi.fn()}
      onHeaderSort={vi.fn()}
    />);
    const viewport = container.querySelector(".grid-viewport") as HTMLDivElement;
    expect(viewport.scrollTop).toBe(140);
    expect(viewport.scrollLeft).toBe(75);

    viewport.scrollTop = 210;
    viewport.scrollLeft = 95;
    fireEvent.scroll(viewport);
    await waitFor(() => expect(onViewportChange).toHaveBeenCalledWith({ scrollTop: 210, scrollLeft: 95 }));
  });

  it("resizes a single column through the layout command", async () => {
    const onApplyEdit = vi.fn().mockResolvedValue(undefined);
    const { container, getByTestId } = render(<CsvGrid
      summary={summary}
      theme="light"
      onApplyEdit={onApplyEdit}
      onSelectionChange={vi.fn()}
      onError={vi.fn()}
      onHeaderSort={vi.fn()}
    />);
    const viewport = container.querySelector(".grid-viewport") as HTMLDivElement;

    fireEvent.pointerDown(viewport, { clientX: 212, clientY: 10, button: 0, pointerId: 7 });
    fireEvent.pointerMove(viewport, { clientX: 272, clientY: 10, buttons: 1, pointerId: 7 });
    expect(getByTestId("grid-spacer").style.width).toBe("4272px");
    fireEvent.pointerUp(viewport, { clientX: 272, clientY: 10, button: 0, pointerId: 7 });

    await waitFor(() => expect(onApplyEdit).toHaveBeenCalledExactlyOnceWith({
      kind: "resizeGrid", axis: "column", sizes: [{ index: 0, size: 220 }], viewRevision: 0,
    }, { documentId: 1 }));
  });

  it("clamps row resizing and exposes the row resize cursor", async () => {
    const onApplyEdit = vi.fn().mockResolvedValue(undefined);
    const { container } = render(<CsvGrid
      summary={summary}
      theme="light"
      onApplyEdit={onApplyEdit}
      onSelectionChange={vi.fn()}
      onError={vi.fn()}
      onHeaderSort={vi.fn()}
    />);
    const viewport = container.querySelector(".grid-viewport") as HTMLDivElement;

    fireEvent.pointerMove(viewport, { clientX: 10, clientY: 60, buttons: 0 });
    expect(viewport.style.cursor).toBe("row-resize");
    fireEvent.pointerDown(viewport, { clientX: 10, clientY: 60, button: 0, pointerId: 3 });
    fireEvent.pointerMove(viewport, { clientX: 10, clientY: -100, buttons: 1, pointerId: 3 });
    fireEvent.pointerUp(viewport, { clientX: 10, clientY: -100, button: 0, pointerId: 3 });

    await waitFor(() => expect(onApplyEdit).toHaveBeenCalledExactlyOnceWith({
      kind: "resizeGrid", axis: "row", sizes: [{ index: 0, size: 20 }], viewRevision: 0,
    }, { documentId: 1 }));
  });

  it.each([
    { axis: "column", first: [125, 10], last: [270, 10], edge: [380, 10], drop: [462, 10], sizes: { 0: 160, 1: 250 }, dimension: "width", before: "4240px", after: "4322px" },
    { axis: "row", first: [10, 47], last: [10, 100], edge: [10, 74], drop: [10, 88], sizes: { 0: 56, 1: 80 }, dimension: "height", before: "2922px", after: "2956px" },
    { axis: "column", first: [125, 10], last: [270, 10], edge: [380, 10], drop: [-20, 10], sizes: { 0: 48, 1: 75 }, dimension: "width", before: "4240px", after: "4035px" },
  ] as const)("keeps $axis proportions from the first movement through the commit", async ({ axis, first, last, edge, drop, sizes, dimension, before, after }) => {
    let confirm!: () => void;
    const onApplyEdit = vi.fn(() => new Promise<void>(resolve => { confirm = resolve; }));
    const gridSummary = { ...summary, rowCount: 4, visibleRowCount: 4, columnCount: 4,
      gridSizing: { columnWidths: { 0: 128, 1: 200, 2: 180 }, rowHeights: { 0: 42, 1: 60, 2: 72 } },
      merges: [{ startRow: 3, endRow: 3, startColumn: 0, endColumn: 3 }],
    };
    const props = { theme: "light" as const, onApplyEdit, onSelectionChange: vi.fn(), onError: vi.fn(), onHeaderSort: vi.fn() };
    const { container, getByTestId, rerender } = render(<CsvGrid {...props} summary={gridSummary} />);
    const viewport = container.querySelector(".grid-viewport")!;
    const extent = () => getByTestId("grid-spacer").style[dimension];
    fireEvent.pointerDown(viewport, { clientX: first[0], clientY: first[1], button: 0 });
    fireEvent.pointerDown(viewport, { clientX: last[0], clientY: last[1], button: 0, shiftKey: true });
    fireEvent.pointerDown(viewport, { clientX: edge[0], clientY: edge[1], button: 0 });
    expect(extent()).toBe(before);
    fireEvent.pointerMove(viewport, {
      clientX: edge[0] + Number(axis === "column"), clientY: edge[1] + Number(axis === "row"), buttons: 1,
    });
    expect(parseInt(extent()) - parseInt(before)).toBe(axis === "column" ? 1 : 2);
    fireEvent.pointerMove(viewport, { clientX: drop[0], clientY: drop[1], buttons: 1 });
    expect(extent()).toBe(after);
    expect(onApplyEdit).not.toHaveBeenCalled();
    fireEvent.pointerUp(viewport, { clientX: drop[0], clientY: drop[1], button: 0 });
    expect(extent()).toBe(after);
    await waitFor(() => expect(onApplyEdit).toHaveBeenCalledExactlyOnceWith({
      kind: "resizeGrid", axis, sizes: Object.entries(sizes).map(([index, size]) => ({ index: Number(index), size })), viewRevision: 0,
    }, { documentId: 1 }));
    expect(extent()).toBe(after);
    const group = axis === "column" ? "columnWidths" : "rowHeights";
    rerender(<CsvGrid {...props} summary={{
      ...gridSummary, gridSizing: { ...gridSummary.gridSizing, [group]: { ...gridSummary.gridSizing[group], ...sizes } },
    }} />);
    await act(async () => confirm());
    expect(extent()).toBe(after);
  });

  it("prioritizes resizing at a boundary and retains sorting inside the header", () => {
    const onHeaderSort = vi.fn();
    const { container } = render(<CsvGrid
      summary={summary}
      theme="light"
      onApplyEdit={vi.fn().mockResolvedValue(undefined)}
      onSelectionChange={vi.fn()}
      onError={vi.fn()}
      onHeaderSort={onHeaderSort}
    />);
    const viewport = container.querySelector(".grid-viewport") as HTMLDivElement;

    fireEvent.pointerDown(viewport, { clientX: 212, clientY: 10, button: 0, pointerId: 1 });
    expect(onHeaderSort).not.toHaveBeenCalled();
    fireEvent.pointerCancel(viewport, { pointerId: 1 });
    fireEvent.pointerDown(viewport, { clientX: 200, clientY: 10, button: 0, pointerId: 2 });
    expect(onHeaderSort).toHaveBeenCalledWith(0);
  });

  it("auto-fits a column from loaded content and restores a row default", async () => {
    vi.mocked(getGridWindow).mockResolvedValue({
      documentId: 1,
      revision: 0,
      viewRevision: 0,
      rowStart: 0,
      columnStart: 0,
      rows: [{ viewIndex: 0, sourceRow: 0, rowId: 1, cells: ["1234567890"] }],
    });
    const onApplyEdit = vi.fn().mockResolvedValue(undefined);
    const { container } = render(<CsvGrid
      summary={{ ...summary, gridSizing: { columnWidths: {}, rowHeights: { 0: 60 } } }}
      theme="light"
      onApplyEdit={onApplyEdit}
      onSelectionChange={vi.fn()}
      onError={vi.fn()}
      onHeaderSort={vi.fn()}
    />);
    await waitFor(() => expect(context.fillText).toHaveBeenCalledWith("1234567890", expect.any(Number), expect.any(Number)));
    const viewport = container.querySelector(".grid-viewport") as HTMLDivElement;

    fireEvent.doubleClick(viewport, { clientX: 212, clientY: 10, button: 0 });
    await waitFor(() => expect(onApplyEdit).toHaveBeenLastCalledWith({
      kind: "resizeGrid", axis: "column", sizes: [{ index: 0, size: 116 }], viewRevision: 0,
    }, { documentId: 1 }));
    fireEvent.doubleClick(viewport, { clientX: 10, clientY: 92, button: 0 });
    await waitFor(() => expect(onApplyEdit).toHaveBeenLastCalledWith({
      kind: "resizeGrid", axis: "row", sizes: [{ index: 0, size: null }], viewRevision: 0,
    }, { documentId: 1 }));
  });

  it("keeps navigation, sizing and copy available in read-only mode while blocking mutations", async () => {
    vi.mocked(getGridWindow).mockResolvedValue({
      documentId: 1,
      revision: 0,
      viewRevision: 0,
      rowStart: 0,
      columnStart: 0,
      rows: [{ viewIndex: 0, sourceRow: 0, rowId: 1, cells: ["copy me"] }],
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onApplyEdit = vi.fn().mockResolvedValue(undefined);
    const onSelectionChange = vi.fn();
    const onHeaderSort = vi.fn();
    const { container, queryByRole } = render(<CsvGrid
      summary={{ ...summary, rowCount: 1, columnCount: 1, visibleRowCount: 1 }}
      theme="light"
      readOnly
      onApplyEdit={onApplyEdit}
      onSelectionChange={onSelectionChange}
      onError={vi.fn()}
      onHeaderSort={onHeaderSort}
    />);
    await waitFor(() => expect(getGridWindow).toHaveBeenCalled());
    const viewport = container.querySelector(".grid-viewport") as HTMLDivElement;

    fireEvent.pointerDown(viewport, { clientX: 80, clientY: 50, button: 0, pointerId: 1 });
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    expect(onSelectionChange).toHaveBeenCalled();

    fireEvent.keyDown(viewport, { key: "x", metaKey: true });
    fireEvent.keyDown(viewport, { key: "v", metaKey: true });
    fireEvent.keyDown(viewport, { key: "Delete" });
    fireEvent.keyDown(viewport, { key: "z" });
    fireEvent.doubleClick(viewport, { clientX: 80, clientY: 50, button: 0 });
    fireEvent.pointerDown(viewport, { clientX: 200, clientY: 10, button: 0, pointerId: 2 });
    fireEvent.contextMenu(viewport, { clientX: 80, clientY: 50 });

    expect(onApplyEdit).not.toHaveBeenCalled();
    expect(onHeaderSort).not.toHaveBeenCalled();
    expect(queryByRole("menu")).toBeNull();
    expect(container.querySelector(".cell-editor")).toBeNull();

    fireEvent.keyDown(viewport, { key: "c", metaKey: true });
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("copy me"));

    fireEvent.pointerDown(viewport, { clientX: 212, clientY: 10, button: 0, pointerId: 3 });
    fireEvent.pointerMove(viewport, { clientX: 232, clientY: 10, buttons: 1, pointerId: 3 });
    fireEvent.pointerUp(viewport, { clientX: 232, clientY: 10, button: 0, pointerId: 3 });
    await waitFor(() => expect(onApplyEdit).toHaveBeenCalledExactlyOnceWith({
      kind: "resizeGrid", axis: "column", sizes: [{ index: 0, size: 180 }], viewRevision: 0,
    }, { documentId: 1 }));
  });
});
