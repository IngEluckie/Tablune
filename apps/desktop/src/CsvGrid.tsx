import {drawCellText,measureWrappedRows,measureCellText} from "./cellTextLayout";
import {mergeAt,mergeAnchor,expandMergedSelection,intersectsRange,enclosesRange} from "./mergedCells";
import { writeMarkedClipboard, clipboardHasMarker } from "./clipboardMarker";
import { cellFont, cellTextColor, sharedBorder, drawBorder } from "./cellStyles";
import { clampSheetZoom, useSheetZoom, zoomAxis } from "./sheetZoom";
import { open, ask } from "@tauri-apps/plugin-dialog";
import { importCellImage, copyImageAssets, pasteImageAssets } from "./ipc";
import { useImageThumbnails } from "./imageThumbnails";
import ImagePreview from "./ImagePreview";
import FormulaInput from "./FormulaInput";
import { cellAddress, parseCellAddress, proposeAutoSum, rangeContains, type AutoSumProposal } from "./autoSum";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createAxisMetrics,
  DEFAULT_COLUMN_WIDTH,
  DEFAULT_ROW_HEIGHT,
  MAX_COLUMN_WIDTH,
  MAX_ROW_HEIGHT,
  MIN_COLUMN_WIDTH,
  MIN_ROW_HEIGHT,
  clampGridSize,
  type AxisMetrics,
} from "./gridSizing";
import {
  getStyleSummary,
  getGridWindow,
  getSessionSummary,
  getSheetCell,
  shiftSheetFormulas,
  clipboardGeneration,
  readNativeClipboard,
  writeNativeClipboard,
} from "./ipc";
import { GRID_PALETTES, type ThemeMode } from "./theme";
import type {
  CellRange,
  CellStyle,
  StylePatch,
  StyleSummary,
  CellImage,
  CellCoordinate,
  CellInfo,
  CellType,
  SheetCellInput,
  DocumentSummary,
  EditCommand,
  GridSizingState,
  GridViewportState,
  GridWindow,
  SelectionMode,
  SelectionRange,
} from "./types";

const pendingCellEdits = new Map<Promise<void>, string>();
// Background persistence waits for confirmed edits without pressing Enter in the cell editor.
export async function waitForCellEdits(targetId?: string) {
  await Promise.all([...pendingCellEdits].filter(([, id]) => !targetId || id === targetId).map(([operation]) => operation));
}
export async function flushCellEdits() {
  const requests: Promise<void>[] = [];
  document.dispatchEvent(
    new CustomEvent("tablune-flush-cell-edits", { detail: requests }),
  );
  await Promise.all([...requests, ...pendingCellEdits.keys()]);
}
let internalClipboard: {
  documentId: number;
  text: string;
  generation: number | null;
  marker: string | null;
  inputs: CellInfo[][];
  merges: CellRange[];
} | null = null;
const MIN_ROWS = 100;
const MIN_COLUMNS = 26;
const WINDOW_OVERSCAN = 12;
const RESIZE_HIT_RADIUS = 5;
const FILL_SCROLL_EDGE = 32;
const FILL_DRAG_THRESHOLD = 4;
const SELECTION_ROW_CHUNK = 400;
export const GRID_WINDOW_COLUMN_LIMIT = 200;

interface CsvGridProps {
  onStyleSummaryChange?: (summary: StyleSummary | null) => void;
  zoom?: number;
  onZoomChange?: (zoom: number) => void;
  onCreateImageProject?: (row: number, column: number) => Promise<void>;
  appliedFunctions?: string;
  summary: DocumentSummary;
  theme: ThemeMode;
  readOnly?: boolean;
  onApplyEdit: (command: EditCommand, target?: { documentId: number; revision?: number }) => Promise<void>;
  onSelectionChange: (selection: SelectionRange) => void;
  onError: (message: string) => void;
  initialSelection?: SelectionRange;
  initialViewport?: GridViewportState;
  onViewportChange?: (viewport: GridViewportState) => void;
  reveal?: { viewRow: number; column: number; nonce: number } | null;
  onHeaderSort: (column: number) => void;
}

interface EditingCell {
  viewRow: number;
  sourceRow: number;
  column: number;
  header: boolean;
  mode: "entry" | "edit";
}

interface GridTarget extends CellCoordinate {
  mode: SelectionMode;
}

interface ResizeTarget {
  axis: "column" | "row";
  index: number;
}

interface ResizeState {
  axis: ResizeTarget["axis"];
  start: number;
  pointerId: number;
  startClientPosition: number;
  baselineSizes: number[];
  referenceSpan: number;
  minimumScale: number;
  maximumScale: number;
  scale: number;
  viewRevision: number;
}

interface ResizePreview {
  axis: ResizeTarget["axis"];
  sizes: Record<number, number>;
}

interface PointerPosition {
  clientX: number;
  clientY: number;
}

function resizeScaleAtPointer(drag: ResizeState, pointer: PointerPosition) {
  const position = drag.axis === "column" ? pointer.clientX : pointer.clientY;
  const scale = 1 + (position - drag.startClientPosition) / drag.referenceSpan;
  return Math.min(drag.maximumScale, Math.max(drag.minimumScale, scale));
}

function resizedDimensions(drag: ResizeState, scale: number): Record<number, number> {
  const sizes: Record<number, number> = {};
  for (const [offset, original] of drag.baselineSizes.entries()) {
    const size = Math.round(original * scale);
    if (size !== original) sizes[drag.start + offset] = size;
  }
  return sizes;
}

interface FillDrag {
  pointerId: number;
  origin: PointerPosition;
  pointer: PointerPosition;
  source: CellRange;
  selection: SelectionRange;
}

const EMPTY_SIZING: GridSizingState = { columnWidths: {}, rowHeights: {} };

export function columnName(index: number): string {
  let value = index + 1;
  let result = "";
  while (value > 0) {
    value -= 1;
    result = String.fromCharCode(65 + (value % 26)) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

export function normalizeSelection(selection: SelectionRange) {
  if(selection.extent)return selection.extent;
  return {
    startRow: Math.min(selection.anchor.row, selection.focus.row),
    endRow: Math.max(selection.anchor.row, selection.focus.row),
    startColumn: Math.min(selection.anchor.column, selection.focus.column),
    endColumn: Math.max(selection.anchor.column, selection.focus.column),
  };
}

export function encodeClipboardMatrix(matrix: string[][]): string {
  return matrix
    .map((row) =>
      row
        .map((value) => {
          if (!/[\t\r\n"]/.test(value)) return value;
          return `"${value.replaceAll('"', '""')}"`;
        })
        .join("\t"),
    )
    .join("\r\n");
}

export function parseClipboardMatrix(text: string): string[][] {
  const rows: string[][] = [[]];
  let value = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      if (quoted && text[index + 1] === '"') {
        value += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (character === "\t" && !quoted) {
      rows.at(-1)?.push(value);
      value = "";
    } else if ((character === "\n" || character === "\r") && !quoted) {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      rows.at(-1)?.push(value);
      rows.push([]);
      value = "";
    } else {
      value += character;
    }
  }
  rows.at(-1)?.push(value);
  if (
    rows.length > 1 &&
    rows.at(-1)?.length === 1 &&
    rows.at(-1)?.[0] === "" &&
    /[\r\n]$/.test(text)
  ) {
    rows.pop();
  }
  return rows;
}

type GridWindowLoader = (
  documentId: number,
  rowStart: number,
  rowCount: number,
  columnStart: number,
  columnCount: number,
) => Promise<GridWindow>;

export async function fetchGridSelectionMatrix(
  documentId: number,
  range: ReturnType<typeof normalizeSelection>,
  loadWindow: GridWindowLoader = getGridWindow,
): Promise<{ matrix: string[][]; sourceRows: number[]; inputs: CellInfo[][] }> {
  const rowAmount = range.endRow - range.startRow + 1;
  const columnAmount = range.endColumn - range.startColumn + 1;
  const matrix: string[][] = [];
  const inputs: CellInfo[][] = [];
  const sourceRows: number[] = [];
  let expectedRevision: number | null = null;
  let expectedViewRevision: number | null = null;

  for (
    let rowOffset = 0;
    rowOffset < rowAmount;
    rowOffset += SELECTION_ROW_CHUNK
  ) {
    const chunkMatrix: string[][] = [];
    const chunkInputs: CellInfo[][] = [];
    const chunkSourceRows: number[] = [];
    for (
      let columnOffset = 0;
      columnOffset < columnAmount;
      columnOffset += GRID_WINDOW_COLUMN_LIMIT
    ) {
      const data = await loadWindow(
        documentId,
        range.startRow + rowOffset,
        Math.min(SELECTION_ROW_CHUNK, rowAmount - rowOffset),
        range.startColumn + columnOffset,
        Math.min(GRID_WINDOW_COLUMN_LIMIT, columnAmount - columnOffset),
      );
      if (data.documentId !== documentId) {
        throw new Error("The document changed while reading the selection.");
      }
      if (expectedRevision === null) {
        expectedRevision = data.revision;
        expectedViewRevision = data.viewRevision;
      } else if (
        data.revision !== expectedRevision ||
        data.viewRevision !== expectedViewRevision
      ) {
        throw new Error(
          "The document view changed while reading the selection.",
        );
      }
      if (columnOffset === 0) {
        for (const row of data.rows) {
          chunkMatrix.push([...row.cells]);
          chunkInputs.push([...(row.inputs ?? [])]);
          chunkSourceRows.push(row.sourceRow);
        }
      } else {
        if (
          data.rows.length !== chunkMatrix.length ||
          data.rows.some(
            (row, index) => row.sourceRow !== chunkSourceRows[index],
          )
        ) {
          throw new Error(
            "The document view changed while reading the selection.",
          );
        }
        for (let index = 0; index < data.rows.length; index += 1) {
          chunkMatrix[index].push(...data.rows[index].cells);
          chunkInputs[index].push(...(data.rows[index].inputs ?? []));
        }
      }
    }
    matrix.push(...chunkMatrix);
    inputs.push(...chunkInputs);
    sourceRows.push(...chunkSourceRows);
  }
  return { matrix, sourceRows, inputs };
}

async function writeClipboard(text: string): Promise<void> {
  if (await writeNativeClipboard(text)) return;
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.append(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("Clipboard access is unavailable.");
}

const DEFAULT_SELECTION: SelectionRange = {
  anchor: { row: 0, column: 0 },
  focus: { row: 0, column: 0 },
  mode: "cells",
};

export default function CsvGrid({
  onStyleSummaryChange,
  zoom: requestedZoom = 1,
  onZoomChange,
  appliedFunctions = "",
  summary,
  theme,
  readOnly = false,
  onApplyEdit,
  onSelectionChange,
  onError,
  initialSelection = DEFAULT_SELECTION,
  initialViewport = { scrollTop: 0, scrollLeft: 0 },
  onViewportChange,
  reveal,
  onHeaderSort,
  onCreateImageProject,
}: CsvGridProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const zoom = clampSheetZoom(requestedZoom);
  const ROW_HEADER_WIDTH = 52 * zoom;
  const COLUMN_HEADER_HEIGHT = 32 * zoom;
  useSheetZoom(viewportRef, zoom, onZoomChange);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragAnchor = useRef<GridTarget | null>(null);
  const fillDrag = useRef<FillDrag | null>(null);
  const fillScrollFrame = useRef<number | null>(null);
  const [fillPreview, setFillPreview] = useState<CellRange | null>(null);
  const [fillHover, setFillHover] = useState(false);
  const requestId = useRef(0);
  const viewportFrame = useRef<number | null>(null);
  const selectAllStage = useRef(0);
  const [windowData, setWindowData] = useState<GridWindow | null>(null);
  const [selection, setSelection] = useState<SelectionRange>(()=>expandMergedSelection(initialSelection,summary.merges??[]));
  const currentSelection = useRef(selection);
  currentSelection.current = selection;
  const [editing, setEditing] = useState<EditingCell | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const [draft, setDraft] = useState("");
  const isSheet = summary.projectId != null;
  const previewRevision = useRef(0);
  const [imagePreview, setImagePreview] = useState<CellInfo | null>(null);
  const thumbnails = useImageThumbnails(summary.documentId, windowData);
  const [activeCell, setActiveCell] = useState<{ focus: CellCoordinate; viewRevision: number; info: CellInfo | null } | null>(null);
  const activeInfo = activeCell?.viewRevision === summary.viewRevision && activeCell.focus.row === selection.focus.row && activeCell.focus.column === selection.focus.column ? activeCell.info : null;
  const [barEditing, setBarEditing] = useState(false);
  const formulaBarRef = useRef<HTMLInputElement>(null);
  const cellEditorRef = useRef<HTMLInputElement>(null);
  const referenceDrag = useRef<{
    anchor: CellCoordinate;
    base: string;
    start: number;
    end: number;
  } | null>(null);
  const pendingEdit = useRef<Promise<void> | null>(null);
  const formatQueue = useRef<Promise<void>>(Promise.resolve());
  const [autoSum, setAutoSum] = useState<(AutoSumProposal & { revision: number }) | null>(null);
  const [sumDestination, setSumDestination] = useState("");
  const [sumError, setSumError] = useState<string | null>(null);
  const [sumWorking, setSumWorking] = useState(false);
  const formulaFocus = useRef<number | null>(null);
  const formulaOperation = useRef(0);
  const formulaContext = useRef({ readOnly, revision: summary.revision, viewRevision: summary.viewRevision });
  formulaContext.current = { readOnly, revision: summary.revision, viewRevision: summary.viewRevision };
  useEffect(() => () => { formulaOperation.current++; }, []);
  useEffect(() => { setAutoSum(null); formulaOperation.current++; }, [summary.revision, summary.viewRevision, readOnly]);
  useLayoutEffect(() => {
    if (formulaFocus.current === null || !barEditing || !editing) return;
    formulaBarRef.current?.focus();
    formulaBarRef.current?.setSelectionRange(formulaFocus.current, formulaFocus.current);
    formulaFocus.current = null;
  }, [barEditing, editing, draft]);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [resizeState, setResizeState] = useState<ResizeState | null>(null);
  const [pendingResize, setPendingResize] = useState<ResizePreview | null>(null);
  const [resizeHover, setResizeHover] = useState<ResizeTarget["axis"] | null>(
    null,
  );
  const initialSizing = summary.gridSizing ?? EMPTY_SIZING;
  useLayoutEffect(() => {
    setResizeState(null);
    setResizeHover(null);
  }, [summary.documentId, summary.viewRevision, readOnly]);
  useLayoutEffect(() => {
    setPendingResize(null);
  }, [summary.documentId, summary.viewRevision]);

  const columnCount = Math.max(MIN_COLUMNS, summary.columnCount, summary.styledColumnCount ?? 0,...(summary.merges??[]).map(m=>m.endColumn+1));
  const styledRows = summary.filtersActive || summary.sortCount > 0
    ? summary.visibleRowCount + Math.max(0, (summary.styledRowCount ?? 0) - summary.rowCount)
    : summary.styledRowCount ?? 0;
  const usedRows = Math.max(summary.visibleRowCount, styledRows, ...(summary.merges ?? []).map(m => m.endRow + 1));
  // Always leave another block of editable blank rows after the used area.
  const rowCount = Math.max(MIN_ROWS, Math.ceil((usedRows + 1) / MIN_ROWS) * MIN_ROWS);
  const activeSizing = useMemo<GridSizingState>(() => {
    const preview = resizeState && resizeState.scale !== 1
      ? { axis: resizeState.axis, sizes: resizedDimensions(resizeState, resizeState.scale) }
      : pendingResize;
    if (!preview) return initialSizing;
    const dimension = preview.axis === "column" ? "columnWidths" : "rowHeights";
    return { ...initialSizing, [dimension]: { ...initialSizing[dimension], ...preview.sizes } };
  }, [initialSizing, resizeState, pendingResize]);
  const columnMetrics = useMemo(
    () =>
      zoomAxis(createAxisMetrics(
        columnCount,
        DEFAULT_COLUMN_WIDTH,
        activeSizing.columnWidths,
      ), zoom),
    [activeSizing.columnWidths, columnCount, zoom],
  );
  const baseRowHeights=useMemo<Record<number,number>>(()=>({...Object.fromEntries((summary.imageRows??[]).map(row=>[row,96])),...activeSizing.rowHeights}),[summary.imageRows,activeSizing.rowHeights]);
  const wrapKey=JSON.stringify([summary.documentId,summary.revision,summary.calculationRevision,summary.viewRevision,activeSizing.columnWidths,baseRowHeights]);
  const [wrappedSizing,setWrappedSizing]=useState<{key:string;heights:Record<number,number>}>({key:"",heights:{}});
  const wrappedHeights=wrappedSizing.key===wrapKey?wrappedSizing.heights:{};
  const rowMetrics = useMemo(()=>{
    const heights={...baseRowHeights};
    for (const [row, height] of Object.entries(wrappedHeights)) {
      const index = Number(row);
      if (activeSizing.rowHeights[index] === undefined) heights[index] = Math.max(height, heights[index] ?? DEFAULT_ROW_HEIGHT);
    }
    return zoomAxis(createAxisMetrics(rowCount,DEFAULT_ROW_HEIGHT,heights),zoom);
  },[activeSizing.rowHeights,baseRowHeights,wrappedSizing,wrapKey,rowCount,zoom]);
  useLayoutEffect(()=>{
    if(!windowData||windowData.documentId!==summary.documentId||windowData.revision!==summary.revision||windowData.viewRevision!==summary.viewRevision||(windowData.calculationRevision!==undefined&&windowData.calculationRevision!==(summary.calculationRevision??0)))return;
    const next=measureWrappedRows(windowData,summary.merges??[],baseRowHeights,wrappedHeights,(a,b)=>columnMetrics.rangeSize(a,b+1)/zoom,measureCellText);
    if(wrappedSizing.key!==wrapKey||JSON.stringify(next)!==JSON.stringify(wrappedHeights))setWrappedSizing({key:wrapKey,heights:next});
  },[windowData,wrapKey,baseRowHeights,columnMetrics,zoom,wrappedSizing,summary.merges]);
  const merges=useMemo(()=>summary.merges??[],[summary.merges]);
  const totalWidth = ROW_HEADER_WIDTH + columnMetrics.totalSize;
  const totalHeight = COLUMN_HEADER_HEIGHT + rowMetrics.totalSize;
  const fillHandleSize = Math.max(6, 8 * zoom);
  const selectedRange = normalizeSelection(selection);
  const fillHandleVisible =
    selection.mode === "cells" && !readOnly && !editing && !resizeState &&
    !merges.some(merge => intersectsRange(selectedRange, merge));

  const cancelFillDrag = useCallback(() => {
    const drag = fillDrag.current;
    fillDrag.current = null;
    if (fillScrollFrame.current !== null) {
      window.cancelAnimationFrame(fillScrollFrame.current);
      fillScrollFrame.current = null;
    }
    const viewport = viewportRef.current;
    if (drag && viewport?.hasPointerCapture?.(drag.pointerId)) {
      viewport.releasePointerCapture(drag.pointerId);
    }
    setFillPreview(null);
    setFillHover(false);
  }, []);

  useLayoutEffect(cancelFillDrag, [cancelFillDrag, summary.documentId, summary.revision, summary.viewRevision, readOnly]);
  useEffect(() => () => {
    if (fillScrollFrame.current !== null) window.cancelAnimationFrame(fillScrollFrame.current);
  }, []);

  const publishSelection = useCallback(
    (next: SelectionRange) => {
      formulaOperation.current++;
      setAutoSum(null);
      const expanded=expandMergedSelection(next,merges);
      currentSelection.current = expanded;
      setSelection(expanded);
      onSelectionChange(expanded);
    },
    [onSelectionChange,merges],
  );

  useEffect(()=>{const next=expandMergedSelection({...selection,extent:undefined},merges);if(JSON.stringify(next)!==JSON.stringify(selection)){setSelection(next);onSelectionChange(next);}},[merges]);
  const loadVisibleWindow = useCallback(async () => {
    const viewport = viewportRef.current;
    if (!viewport || resizeState) return;
    const visibleFirstRow = rowMetrics.indexAt(
      viewport.scrollTop - COLUMN_HEADER_HEIGHT,
    );
    const visibleLastRow = rowMetrics.indexAt(
      viewport.scrollTop + viewport.clientHeight - COLUMN_HEADER_HEIGHT,
    );
    const firstRow = Math.max(0, visibleFirstRow - WINDOW_OVERSCAN);
    const rowAmount = Math.min(
      rowCount - firstRow,
      visibleLastRow - firstRow + 1 + WINDOW_OVERSCAN,
    );
    const visibleFirstColumn = columnMetrics.indexAt(
      viewport.scrollLeft - ROW_HEADER_WIDTH,
    );
    const visibleLastColumn = columnMetrics.indexAt(
      viewport.scrollLeft + viewport.clientWidth - ROW_HEADER_WIDTH,
    );
    const firstColumn = Math.max(0, visibleFirstColumn - 2);
    const columnAmount = Math.min(
      columnCount - firstColumn,
      visibleLastColumn - firstColumn + 4,
    );
    const currentRequest = ++requestId.current;
    try {
      const data = await getGridWindow(
        summary.documentId,
        firstRow,
        rowAmount,
        firstColumn,
        columnAmount,
      );
      if (
        currentRequest === requestId.current &&
        data.documentId === summary.documentId
      )
        setWindowData(data);
    } catch (reason) {
      onError(String(reason));
    }
  }, [
    columnCount,
    columnMetrics,
    onError,
    resizeState,
    rowCount,
    rowMetrics,
    summary.documentId,
  ]);

  useEffect(() => {
    requestId.current += 1;
    setWindowData(null);
    setImagePreview(null);
    setEditing(null);
    setContextMenu(null);
    const restored=expandMergedSelection(initialSelection,merges);
    setSelection(restored);
    if(merges.length)onSelectionChange(restored);
    // Selection is echoed by the workspace after every click. Restore it only
    // when changing documents, without resetting an edit or its loaded cells.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary.documentId]);

  useEffect(() => {
    if (readOnly) {
      setEditing(null);
      setContextMenu(null);
    }
  }, [readOnly]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    viewport.scrollTop = initialViewport.scrollTop;
    viewport.scrollLeft = initialViewport.scrollLeft;
    draw();
    void loadVisibleWindow();
    // Initial values belong to the mounted document. Subsequent scroll updates are reported upward.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary.documentId]);

  useEffect(
    () => () => {
      if (viewportFrame.current !== null)
        window.cancelAnimationFrame(viewportFrame.current);
    },
    [],
  );

  useEffect(() => {
    void loadVisibleWindow();
  }, [
    loadVisibleWindow,
    summary.revision,
    summary.viewRevision,
    summary.calculationRevision,
  ]);

  const cachedRow = useCallback(
    (viewRow: number) => {
      if (windowData?.documentId !== summary.documentId || windowData.viewRevision !== summary.viewRevision) return undefined;
      return windowData?.rows.find((row) => row.viewIndex === viewRow);
    },
    [windowData, summary.documentId, summary.viewRevision],
  );

  const getCell = useCallback(
    (viewRow: number, column: number): string => {
      const row = cachedRow(viewRow);
      if (!row || !windowData) return "";
      return row.cells[column - windowData.columnStart] ?? "";
    },
    [cachedRow, windowData],
  );

  const draw = useCallback(() => {
    const viewport = viewportRef.current;
    const canvas = canvasRef.current;
    if (!viewport || !canvas) return;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.floor(width * scale);
    canvas.height = Math.floor(height * scale);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    canvas.style.transform = `translate(${viewport.scrollLeft}px, ${viewport.scrollTop}px)`;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    context.font =
      `${13 * zoom}px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`;
    context.textBaseline = "middle";
    const firstColumn = columnMetrics.indexAt(
      viewport.scrollLeft - ROW_HEADER_WIDTH,
    );
    const lastColumn = columnMetrics.indexAt(
      viewport.scrollLeft + width - ROW_HEADER_WIDTH,
    );
    const firstRow = rowMetrics.indexAt(
      viewport.scrollTop - COLUMN_HEADER_HEIGHT,
    );
    const lastRow = rowMetrics.indexAt(
      viewport.scrollTop + height - COLUMN_HEADER_HEIGHT,
    );
    const range = normalizeSelection(selection.mode === "cells" ? selection : { ...selection, extent: undefined });
    const palette = GRID_PALETTES[theme];
    context.fillStyle = palette.background;
    context.fillRect(0, 0, width, height);

    context.save();
    context.beginPath();
    context.rect(ROW_HEADER_WIDTH, 0, Math.max(0, width - ROW_HEADER_WIDTH), COLUMN_HEADER_HEIGHT);
    context.clip();
    for (let column = firstColumn; column <= lastColumn; column += 1) {
      const columnWidth = columnMetrics.sizeAt(column);
      const x =
        ROW_HEADER_WIDTH + columnMetrics.offsetAt(column) - viewport.scrollLeft;
      const selected =
        selection.mode === "columns" &&
        column >= range.startColumn &&
        column <= range.endColumn;
      context.fillStyle =
        selected || column === selection.focus.column
          ? palette.activeHeader
          : palette.header;
      context.fillRect(x, 0, columnWidth, COLUMN_HEADER_HEIGHT);
      context.fillStyle = palette.headerText;
      context.textAlign = "center";
      const label = summary.headerEnabled
        ? (summary.headerNames[column] ?? columnName(column))
        : columnName(column);
      context.save();
      context.beginPath();
      context.rect(
        x + 4,
        0,
        Math.max(0, columnWidth - 8),
        COLUMN_HEADER_HEIGHT,
      );
      context.clip();
      context.fillText(label, x + columnWidth / 2, COLUMN_HEADER_HEIGHT / 2);
      if (column < summary.headerNames.length) {
        context.fillStyle = palette.headerIcon;
        context.textAlign = "right";
        context.fillText("↕", x + columnWidth - 9 * zoom, COLUMN_HEADER_HEIGHT / 2);
      }
      context.restore();
    }

    context.restore();
    context.save();
    context.beginPath();
    context.rect(0, COLUMN_HEADER_HEIGHT, width, Math.max(0, height - COLUMN_HEADER_HEIGHT));
    context.clip();
    for (let row = firstRow; row <= lastRow; row += 1) {
      const rowHeight = rowMetrics.sizeAt(row);
      const y =
        COLUMN_HEADER_HEIGHT + rowMetrics.offsetAt(row) - viewport.scrollTop;
      const rowSelected =
        selection.mode === "rows" &&
        row >= range.startRow &&
        row <= range.endRow;
      context.fillStyle =
        rowSelected || row === selection.focus.row
          ? palette.activeHeader
          : palette.header;
      context.fillRect(0, y, ROW_HEADER_WIDTH, rowHeight);
      context.fillStyle = palette.rowHeaderText;
      context.textAlign = "center";
      const sourceRow = cachedRow(row)?.sourceRow;
      context.fillText(
        String((sourceRow ?? row) + 1),
        ROW_HEADER_WIDTH / 2,
        y + rowHeight / 2,
      );
      context.save();
      context.beginPath();
      context.rect(ROW_HEADER_WIDTH, COLUMN_HEADER_HEIGHT, Math.max(0, width - ROW_HEADER_WIDTH), Math.max(0, height - COLUMN_HEADER_HEIGHT));
      context.clip();
      for (let column = firstColumn; column <= lastColumn; column += 1) {
        const columnWidth = columnMetrics.sizeAt(column);
        const x =
          ROW_HEADER_WIDTH +
          columnMetrics.offsetAt(column) -
          viewport.scrollLeft;
        const selected =
          row >= range.startRow &&
          row <= range.endRow &&
          column >= range.startColumn &&
          column <= range.endColumn;
        const info = cachedRow(row)?.inputs?.[column - (windowData?.columnStart ?? 0)];
        const style = info?.style;
        if (style?.background) {
          context.fillStyle = style.background;
          context.fillRect(x, y, columnWidth, rowHeight);
        }
        if (selected) {
          context.save();
          context.fillStyle = palette.selectionFill;
          if (style?.background) context.globalAlpha = 0.25;
          context.fillRect(x, y, columnWidth, rowHeight);
          context.restore();
        }
        context.fillStyle = info?.error ? "#b94141" : cellTextColor(style, palette.cellText);
        context.textAlign = style?.alignment || "left";
        context.save();
        context.beginPath();
        context.rect(x + 6 * zoom, y, Math.max(0, columnWidth - 12 * zoom), rowHeight);
        context.clip();
        context.font = cellFont(style, zoom);
        const cellImage = cachedRow(row)?.inputs?.[column - (windowData?.columnStart ?? 0)]?.image;
        const bitmap = cellImage ? thumbnails.get(cellImage.assetId) : undefined;
        if (bitmap) {
          const scale = Math.min((columnWidth - 16 * zoom) / bitmap.width, (rowHeight - 8 * zoom) / bitmap.height);
          const w = bitmap.width * scale, h = bitmap.height * scale;
          context.drawImage(bitmap, x + (columnWidth - w) / 2, y + (rowHeight - h) / 2, w, h);
        } else {
          const text = cellImage ? `▧ ${cellImage.name}` : getCell(row, column);
          drawCellText(context,text,style,x,y,columnWidth,rowHeight,zoom,COLUMN_HEADER_HEIGHT,height);
        }
        context.restore();
      }
      context.restore();
    }
    context.restore();

    context.strokeStyle = palette.gridLine;
    context.lineWidth = 1;
    context.beginPath();
    for (let column = firstColumn; column <= lastColumn + 1; column += 1) {
      const x =
        ROW_HEADER_WIDTH +
        columnMetrics.offsetAt(column) -
        viewport.scrollLeft +
        0.5;
      if (x >= ROW_HEADER_WIDTH) {
        context.moveTo(x, 0);
        context.lineTo(x, height);
      }
    }
    for (let row = firstRow; row <= lastRow + 1; row += 1) {
      const y =
        COLUMN_HEADER_HEIGHT +
        rowMetrics.offsetAt(row) -
        viewport.scrollTop +
        0.5;
      if (y >= COLUMN_HEADER_HEIGHT) {
        context.moveTo(0, y);
        context.lineTo(width, y);
      }
    }
    context.moveTo(ROW_HEADER_WIDTH + 0.5, 0);
    context.lineTo(ROW_HEADER_WIDTH + 0.5, height);
    context.moveTo(0, COLUMN_HEADER_HEIGHT + 0.5);
    context.lineTo(width, COLUMN_HEADER_HEIGHT + 0.5);
    context.stroke();

    // Custom edges overlay grid lines. Resolve each shared edge exactly once.
    const styleAt = (r: number, c: number): CellStyle | undefined => cachedRow(r)?.inputs?.[c - (windowData?.columnStart ?? 0)]?.style;
    context.save();
    context.beginPath();
    context.rect(ROW_HEADER_WIDTH, COLUMN_HEADER_HEIGHT, Math.max(0, width - ROW_HEADER_WIDTH), Math.max(0, height - COLUMN_HEADER_HEIGHT));
    context.clip();
    for (let row = firstRow; row <= lastRow; row++) {
      const y = COLUMN_HEADER_HEIGHT + rowMetrics.offsetAt(row) - viewport.scrollTop;
      const rh = rowMetrics.sizeAt(row);
      for (let col = firstColumn; col <= lastColumn; col++) {
        const x = ROW_HEADER_WIDTH + columnMetrics.offsetAt(col) - viewport.scrollLeft;
        const cw = columnMetrics.sizeAt(col);
        const style = styleAt(row, col);
        drawBorder(context, sharedBorder(style?.top, styleAt(row - 1, col)?.bottom), x, y, x + cw, y, zoom);
        drawBorder(context, sharedBorder(style?.left, styleAt(row, col - 1)?.right), x, y, x, y + rh, zoom);
        if (row === lastRow) drawBorder(context, sharedBorder(styleAt(row + 1, col)?.top, style?.bottom), x, y + rh, x + cw, y + rh, zoom);
        if (col === lastColumn) drawBorder(context, sharedBorder(styleAt(row, col + 1)?.left, style?.right), x + cw, y, x + cw, y + rh, zoom);
      }
    }
    context.restore();

    context.save();context.beginPath();context.rect(ROW_HEADER_WIDTH,COLUMN_HEADER_HEIGHT,Math.max(0,width-ROW_HEADER_WIDTH),Math.max(0,height-COLUMN_HEADER_HEIGHT));context.clip();
    for(const m of merges){
      if(m.endRow<firstRow||m.startRow>lastRow||m.endColumn<firstColumn||m.startColumn>lastColumn)continue;
      const info=windowData?.mergedCells?.find(c=>c.row===m.startRow&&c.column===m.startColumn)??cachedRow(m.startRow)?.inputs?.[m.startColumn-(windowData?.columnStart??0)];
      const style=info?.style;
      const x=ROW_HEADER_WIDTH+columnMetrics.offsetAt(m.startColumn)-viewport.scrollLeft,y=COLUMN_HEADER_HEIGHT+rowMetrics.offsetAt(m.startRow)-viewport.scrollTop;
      const w=columnMetrics.rangeSize(m.startColumn,m.endColumn+1),h=rowMetrics.rangeSize(m.startRow,m.endRow+1);
      context.fillStyle=style?.background||palette.background;context.fillRect(x,y,w,h);
      if(intersectsRange(range,m)){context.save();context.fillStyle=palette.selectionFill;if(style?.background)context.globalAlpha=.25;context.fillRect(x,y,w,h);context.restore();}
      context.strokeStyle=palette.gridLine;context.lineWidth=1;context.strokeRect(x+.5,y+.5,w,h);
      // Preserve each perimeter segment's style while suppressing all interior borders.
      for(let c=Math.max(m.startColumn,firstColumn);c<=Math.min(m.endColumn,lastColumn);c++){
        const sx=ROW_HEADER_WIDTH+columnMetrics.offsetAt(c)-viewport.scrollLeft,cw=columnMetrics.sizeAt(c);
        drawBorder(context,sharedBorder(styleAt(m.startRow,c)?.top,styleAt(m.startRow-1,c)?.bottom),sx,y,sx+cw,y,zoom);
        drawBorder(context,sharedBorder(styleAt(m.endRow,c)?.bottom,styleAt(m.endRow+1,c)?.top),sx,y+h,sx+cw,y+h,zoom);
      }
      for(let r=Math.max(m.startRow,firstRow);r<=Math.min(m.endRow,lastRow);r++){
        const sy=COLUMN_HEADER_HEIGHT+rowMetrics.offsetAt(r)-viewport.scrollTop,rh=rowMetrics.sizeAt(r);
        drawBorder(context,sharedBorder(styleAt(r,m.startColumn)?.left,styleAt(r,m.startColumn-1)?.right),x,sy,x,sy+rh,zoom);
        drawBorder(context,sharedBorder(styleAt(r,m.endColumn)?.right,styleAt(r,m.endColumn+1)?.left),x+w,sy,x+w,sy+rh,zoom);
      }
      context.save();context.beginPath();context.rect(x+6*zoom,y,Math.max(0,w-12*zoom),h);context.clip();context.fillStyle=info?.error?"#b94141":cellTextColor(style,palette.cellText);context.font=cellFont(style,zoom);context.textAlign=style?.alignment??"left";
      const bitmap=info?.image?thumbnails.get(info.image.assetId):undefined;
      if(bitmap){const scale=Math.min((w-16*zoom)/bitmap.width,(h-8*zoom)/bitmap.height);context.drawImage(bitmap,x+(w-bitmap.width*scale)/2,y+(h-bitmap.height*scale)/2,bitmap.width*scale,bitmap.height*scale);}
      else {drawCellText(context,info?.display??getCell(m.startRow,m.startColumn),style,x,y,w,h,zoom,COLUMN_HEADER_HEIGHT,height);}
      context.restore();
    }
    context.restore();
    const selectedX =
      ROW_HEADER_WIDTH +
      columnMetrics.offsetAt(range.startColumn) -
      viewport.scrollLeft;
    const selectedY =
      COLUMN_HEADER_HEIGHT +
      rowMetrics.offsetAt(range.startRow) -
      viewport.scrollTop;
    context.save();
    context.beginPath();
    context.rect(ROW_HEADER_WIDTH, COLUMN_HEADER_HEIGHT, Math.max(0, width - ROW_HEADER_WIDTH), Math.max(0, height - COLUMN_HEADER_HEIGHT));
    context.clip();
    context.strokeStyle = palette.selectionStroke;
    context.lineWidth = 2;
    context.strokeRect(
      selectedX + 1,
      selectedY + 1,
      columnMetrics.rangeSize(range.startColumn, range.endColumn + 1) - 2,
      rowMetrics.rangeSize(range.startRow, range.endRow + 1) - 2,
    );
    if (fillHandleVisible) {
      context.fillStyle = palette.selectionStroke;
      context.fillRect(
        ROW_HEADER_WIDTH + columnMetrics.offsetAt(range.endColumn + 1) - viewport.scrollLeft - fillHandleSize,
        COLUMN_HEADER_HEIGHT + rowMetrics.offsetAt(range.endRow + 1) - viewport.scrollTop - fillHandleSize,
        fillHandleSize,
        fillHandleSize,
      );
    }
    if (fillPreview) {
      context.lineWidth = 1;
      context.setLineDash([4, 3]);
      context.strokeRect(
        ROW_HEADER_WIDTH + columnMetrics.offsetAt(fillPreview.startColumn) - viewport.scrollLeft + 0.5,
        COLUMN_HEADER_HEIGHT + rowMetrics.offsetAt(fillPreview.startRow) - viewport.scrollTop + 0.5,
        columnMetrics.rangeSize(fillPreview.startColumn, fillPreview.endColumn + 1) - 1,
        rowMetrics.rangeSize(fillPreview.startRow, fillPreview.endRow + 1) - 1,
      );
    }
    context.restore();
  }, [
    zoom,
    ROW_HEADER_WIDTH,
    COLUMN_HEADER_HEIGHT,
    cachedRow,
    thumbnails,
    windowData,
    merges,
    columnMetrics,
    getCell,
    rowMetrics,
    selection,
    fillHandleSize,
    fillHandleVisible,
    fillPreview,
    summary.headerEnabled,
    summary.headerNames,
    theme,
  ]);

  const viewportCallbacks = useRef({ draw, loadVisibleWindow, scrollFillDrag });
  viewportCallbacks.current = { draw, loadVisibleWindow, scrollFillDrag };
  useLayoutEffect(() => { draw(); }, [draw]);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const observer = new ResizeObserver(() => {
      viewportCallbacks.current.draw();
      void viewportCallbacks.current.loadVisibleWindow();
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  const boundaryAt = (metrics: AxisMetrics, offset: number): number | null => {
    if (offset < 0 || offset > metrics.totalSize) return null;
    const index = metrics.indexAt(offset);
    if (
      index > 0 &&
      Math.abs(offset - metrics.offsetAt(index)) <= RESIZE_HIT_RADIUS
    )
      return index - 1;
    if (Math.abs(offset - metrics.offsetAt(index + 1)) <= RESIZE_HIT_RADIUS)
      return index;
    return null;
  };

  const resizeTargetFromPointer = (event: {
    clientX: number;
    clientY: number;
  }): ResizeTarget | null => {
    const viewport = viewportRef.current;
    if (!viewport) return null;
    const rect = viewport.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    const localY = event.clientY - rect.top;
    const absoluteX = localX + viewport.scrollLeft;
    const absoluteY = localY + viewport.scrollTop;
    if (localY < COLUMN_HEADER_HEIGHT && localX >= ROW_HEADER_WIDTH) {
      const index = boundaryAt(columnMetrics, absoluteX - ROW_HEADER_WIDTH);
      if (index !== null) return { axis: "column", index };
    }
    if (localX < ROW_HEADER_WIDTH && localY >= COLUMN_HEADER_HEIGHT) {
      const index = boundaryAt(rowMetrics, absoluteY - COLUMN_HEADER_HEIGHT);
      if (index !== null) return { axis: "row", index };
    }
    return null;
  };

  const targetFromPointer = (event: {
    clientX: number;
    clientY: number;
  }): GridTarget | null => {
    const viewport = viewportRef.current;
    if (!viewport) return null;
    const rect = viewport.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    const localY = event.clientY - rect.top;
    const absoluteX = localX + viewport.scrollLeft;
    const absoluteY = localY + viewport.scrollTop;
    if (localX < ROW_HEADER_WIDTH && localY < COLUMN_HEADER_HEIGHT) {
      return { row: 0, column: 0, mode: "cells" };
    }
    if (localY < COLUMN_HEADER_HEIGHT) {
      return {
        row: 0,
        column: columnMetrics.indexAt(absoluteX - ROW_HEADER_WIDTH),
        mode: "columns",
      };
    }
    if (localX < ROW_HEADER_WIDTH) {
      return {
        row: rowMetrics.indexAt(absoluteY - COLUMN_HEADER_HEIGHT),
        column: 0,
        mode: "rows",
      };
    }
    return {
      ...mergeAnchor(merges,{row:rowMetrics.indexAt(absoluteY - COLUMN_HEADER_HEIGHT),column:columnMetrics.indexAt(absoluteX - ROW_HEADER_WIDTH)}),
      mode: "cells",
    };
  };

  const overFillHandle = (pointer: PointerPosition) => {
    const viewport = viewportRef.current;
    if (!viewport || !fillHandleVisible) return false;
    const bounds = viewport.getBoundingClientRect();
    const x = pointer.clientX - bounds.left;
    const y = pointer.clientY - bounds.top;
    if (x < ROW_HEADER_WIDTH || y < COLUMN_HEADER_HEIGHT || x >= viewport.clientWidth || y >= viewport.clientHeight) return false;
    const right = ROW_HEADER_WIDTH + columnMetrics.offsetAt(selectedRange.endColumn + 1) - viewport.scrollLeft;
    const bottom = COLUMN_HEADER_HEIGHT + rowMetrics.offsetAt(selectedRange.endRow + 1) - viewport.scrollTop;
    return x >= right - fillHandleSize && x <= right && y >= bottom - fillHandleSize && y <= bottom;
  };

  const hasFillMovement = (drag: FillDrag, pointer: PointerPosition) =>
    Math.hypot(pointer.clientX - drag.origin.clientX, pointer.clientY - drag.origin.clientY) >= FILL_DRAG_THRESHOLD;

  function fillRangeAtPointer(drag: FillDrag, pointer: PointerPosition): CellRange | null {
    const viewport = viewportRef.current;
    if (!viewport || !hasFillMovement(drag, pointer)) return null;
    const bounds = viewport.getBoundingClientRect();
    const x = Math.max(ROW_HEADER_WIDTH, Math.min(pointer.clientX - bounds.left, viewport.clientWidth - 1)) + viewport.scrollLeft - ROW_HEADER_WIDTH;
    const y = Math.max(COLUMN_HEADER_HEIGHT, Math.min(pointer.clientY - bounds.top, viewport.clientHeight - 1)) + viewport.scrollTop - COLUMN_HEADER_HEIGHT;
    const { source } = drag;
    const row = rowMetrics.indexAt(y);
    const column = columnMetrics.indexAt(x);
    const outsideRows = row < source.startRow || row > source.endRow;
    const outsideColumns = column < source.startColumn || column > source.endColumn;
    if (!outsideRows && !outsideColumns) return null;
    const rowDistance = Math.max(rowMetrics.offsetAt(source.startRow) - y, y - rowMetrics.offsetAt(source.endRow + 1), 0);
    const colDistance = Math.max(columnMetrics.offsetAt(source.startColumn) - x, x - columnMetrics.offsetAt(source.endColumn + 1), 0);
    if (outsideRows && (!outsideColumns || rowDistance >= colDistance)) {
      return { ...source, startRow: Math.min(source.startRow, row), endRow: Math.max(source.endRow, row) };
    }
    return { ...source, startColumn: Math.min(source.startColumn, column), endColumn: Math.max(source.endColumn, column) };
  }

  function previewFillDrag(drag: FillDrag) {
    const range = fillRangeAtPointer(drag, drag.pointer);
    setFillPreview(previous => (
      previous && range && enclosesRange(previous, range) && enclosesRange(range, previous) ? previous : range
    ));
  }

  function scrollFillDrag() {
    fillScrollFrame.current = null;
    const viewport = viewportRef.current;
    const drag = fillDrag.current;
    if (!viewport || !drag || !hasFillMovement(drag, drag.pointer)) return;
    const { pointer, origin, source } = drag;
    const range = fillRangeAtPointer(drag, pointer);
    const vertical = range
      ? range.startRow !== source.startRow || range.endRow !== source.endRow
      : Math.abs(pointer.clientY - origin.clientY) >= Math.abs(pointer.clientX - origin.clientX);
    const bounds = viewport.getBoundingClientRect();
    const offset = vertical ? pointer.clientY - bounds.top : pointer.clientX - bounds.left;
    const start = vertical ? COLUMN_HEADER_HEIGHT : ROW_HEADER_WIDTH;
    const end = vertical ? viewport.clientHeight : viewport.clientWidth;
    const edge = Math.min(FILL_SCROLL_EDGE, (end - start) / 3);
    const delta = offset < start + edge ? offset - start - edge : Math.max(0, offset - end + edge);
    if (!delta) return;
    const previous = vertical ? viewport.scrollTop : viewport.scrollLeft;
    const next = previous + Math.sign(delta) * Math.min(28, Math.ceil(Math.abs(delta) / 2));
    if (vertical) viewport.scrollTop = next;
    else viewport.scrollLeft = next;
    if ((vertical ? viewport.scrollTop : viewport.scrollLeft) === previous) return;
    previewFillDrag(drag);
    fillScrollFrame.current = window.requestAnimationFrame(() => viewportCallbacks.current.scrollFillDrag());
  }

  const applyFill = (drag: FillDrag, range: CellRange, alternate: boolean) => {
    const { source } = drag;
    const { documentId, revision, viewRevision } = summary;
    const operation = onApplyEdit(
      { kind: "fillCells", source, range, viewRevision, alternate },
      { documentId, revision },
    );
    trackCellEdit(operation);
    void operation.then(() => {
      if (!viewportRef.current || currentSelection.current !== drag.selection) return;
      publishSelection({
        anchor: { row: range.startRow, column: range.startColumn },
        focus: { row: range.endRow, column: range.endColumn },
        mode: "cells",
      });
    }, reason => {
      if (viewportRef.current) onError(String(reason));
    });
  };

  const submitSizing = (command: Extract<EditCommand, { kind: "resizeGrid" | "resetGridSizing" }>) => {
    const operation = commitEdit().then(() => onApplyEdit(command, { documentId: summary.documentId }));
    trackCellEdit(operation);
    return operation;
  };

  const autoFit = (target: ResizeTarget) => {
    const command = { kind: "resizeGrid" as const, axis: target.axis, viewRevision: summary.viewRevision };
    if (target.axis === "row") return submitSizing({ ...command, sizes: [{ index: target.index, size: null }] });
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (context)
      context.font =
        "13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    const label = summary.headerEnabled
      ? (summary.headerNames[target.index] ?? columnName(target.index))
      : columnName(target.index);
    const values = [label];
    if (
      windowData &&
      target.index >= windowData.columnStart &&
      windowData.rows.some(
        (row) => target.index - windowData.columnStart < row.cells.length,
      )
    ) {
      for (const row of windowData.rows)
        values.push(row.cells[target.index - windowData.columnStart] ?? "");
    }
    const measured = Math.max(
      ...values.map(
        (value) => context?.measureText?.(value).width ?? value.length * 7,
      ),
    );
    const iconAllowance = target.index < summary.headerNames.length ? 28 : 0;
    const width = clampGridSize(
      measured + 16 + iconAllowance,
      MIN_COLUMN_WIDTH,
      MAX_COLUMN_WIDTH,
    );
    return submitSizing({ ...command, sizes: [{ index: target.index, size: width }] });
  };

  const rangeForTarget = (
    target: GridTarget,
    extend: boolean,
  ): SelectionRange => {
    const anchor = extend
      ? selection.anchor
      : { row: target.row, column: target.column };
    if (target.mode === "rows") {
      return {
        anchor: { row: anchor.row, column: 0 },
        focus: {
          row: target.row,
          column: Math.max(0, Math.max(summary.columnCount, summary.styledColumnCount ?? 0) - 1),
        },
        mode: "rows",
      };
    }
    if (target.mode === "columns") {
      return {
        anchor: { row: 0, column: anchor.column },
        focus: {
          row: Math.max(0, Math.max(summary.visibleRowCount, !summary.filtersActive && summary.sortCount === 0 ? summary.styledRowCount ?? 0 : 0) - 1),
          column: target.column,
        },
        mode: "columns",
      };
    }
    return {
      anchor,
      focus: { row: target.row, column: target.column },
      mode: "cells",
    };
  };

  const knownSourceRowForView = (viewRow: number): number | null => {
    const headerOffset = Number(summary.headerEnabled && !isSheet);
    if (viewRow >= summary.visibleRowCount) {
      return Math.max(summary.rowCount, headerOffset) + viewRow - summary.visibleRowCount;
    }
    const cached = cachedRow(viewRow);
    if (cached) return cached.sourceRow;
    if (!summary.filtersActive && summary.sortCount === 0) {
      return viewRow + headerOffset;
    }
    return null;
  };

  const sourceRowForView = async (viewRow: number): Promise<number | null> => {
    const known = knownSourceRowForView(viewRow);
    if (known !== null) return known;
    const data = await getGridWindow(summary.documentId, viewRow, 1, 0, 1);
    if (data.documentId !== summary.documentId) return null;
    return data.rows[0]?.sourceRow ?? null;
  };

  const beginEditing = async (target: GridTarget) => {
    target={...target,...mergeAnchor(merges,target)};
    if (readOnly) return;
    if (target.mode === "columns" && summary.headerEnabled && !isSheet) {
      setDraft(summary.headerValues[target.column] ?? "");
      setEditing({
        viewRow: -1,
        sourceRow: 0,
        column: target.column,
        header: true,
        mode: "edit",
      });
      return;
    }
    if (target.mode !== "cells") return;
    const sourceRow = await sourceRowForView(target.row);
    if (sourceRow === null) return;
    if (isSheet) {
      const info = await getSheetCell(summary.documentId, sourceRow, target.column);
      if (info.image) { previewRevision.current = summary.revision; setImagePreview(info); return; }
    }
    publishSelection(rangeForTarget(target, false));
    setBarEditing(false);
    setDraft(
      isSheet
        ? (await getSheetCell(summary.documentId, sourceRow, target.column))
            .source
        : getCell(target.row, target.column),
    );
    setEditing({
      viewRow: target.row,
      sourceRow,
      column: target.column,
      header: false,
      mode: "edit",
    });
  };

  const trackCellEdit = (operation: Promise<void>) => {
    pendingEdit.current = operation;
    pendingCellEdits.set(operation, summary.projectId != null ? `project:${summary.projectId}` : `csv:${summary.documentId}`);
    const settled = () => {
      if (pendingEdit.current === operation) pendingEdit.current = null;
      pendingCellEdits.delete(operation);
    };
    void operation.then(settled, settled);
  };

  const commitEdit = (): Promise<void> => {
    const target = editingRef.current;
    if (!target) return pendingEdit.current ?? Promise.resolve();
    // Enter and blur can commit the same editor before React renders again.
    editingRef.current = null;
    const focusedAtCommit = document.activeElement;
    setEditing(null);
    setBarEditing(false);
    if (readOnly) return Promise.resolve();
    const command: EditCommand = {
      kind: isSheet ? "setSheetCells" : "setCells",
      cells: [{ row: target.sourceRow, column: target.column, value: draft }],
    };
    // Apply consecutive cells in order so each uses the latest revision.
    const operation = pendingEdit.current
      ? pendingEdit.current.then(() => onApplyEdit(command))
      : onApplyEdit(command);
    trackCellEdit(operation);
    void operation.then(() => {
      if (document.activeElement === focusedAtCommit || document.activeElement === document.body)
        viewportRef.current?.focus({ preventScroll: true });
    }, () => {});
    return operation;
  };
  useEffect(() => {
    const flush = (event: Event) => {
      if (editing || pendingEdit.current)
        (event as CustomEvent<Promise<void>[]>).detail.push(commitEdit());
    };
    document.addEventListener("tablune-flush-cell-edits", flush);
    return () =>
      document.removeEventListener("tablune-flush-cell-edits", flush);
  });

  const fetchSelectionMatrix = async (): Promise<{
    matrix: string[][];
    sourceRows: number[];
    inputs: CellInfo[][];
  }> => {
    const range = normalizeSelection(selection);
    return fetchGridSelectionMatrix(summary.documentId, range);
  };

  const insertFunction = async (name: string) => {
    if (!isSheet || readOnly || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name)) return;
    const token = ++formulaOperation.current;
    await pendingEdit.current;
    const sourceRow = await sourceRowForView(selection.focus.row);
    if (sourceRow === null) return;
    const info = await getSheetCell(summary.documentId, sourceRow, selection.focus.column);
    if (token !== formulaOperation.current || formulaContext.current.readOnly) return;
    if (info.image) throw new Error("Selecciona una celda sin imagen para insertar la fórmula.");
    setAutoSum(null);
    setActiveCell({ focus: selection.focus, viewRevision: summary.viewRevision, info });
    const input = barEditing ? formulaBarRef.current : cellEditorRef.current;
    const base = editing && draft.startsWith("=") ? draft : "=";
    const start = base === "=" ? 1 : input?.selectionStart ?? base.length;
    const end = base === "=" ? 1 : input?.selectionEnd ?? start;
    setDraft(base.slice(0, start) + `${name}()` + base.slice(end));
    formulaFocus.current = start + name.length + 1;
    setBarEditing(true);
    setEditing({ viewRow: selection.focus.row, sourceRow, column: selection.focus.column, header: false, mode: "edit" });
  };

  const prepareAutoSum = async () => {
    if (!isSheet || readOnly) return;
    if (summary.filtersActive || summary.sortCount) throw new Error("Quita los filtros y la ordenación de la vista antes de usar Autosuma.");
    // Commit an active editor before deriving a proposal from the data.
    if (editing || pendingEdit.current) { await commitEdit(); throw new Error("La edición se guardó. Vuelve a pulsar Autosuma para usar los datos actualizados."); }
    const token = ++formulaOperation.current;
    setSumWorking(true); setSumError(null); setAutoSum(null);
    try {
      const blocks = new Map<string, Promise<GridWindow>>();
      const proposal = await proposeAutoSum(selection, async cell => {
        const row = Math.floor(cell.row / 100) * 100, column = Math.floor(cell.column / 20) * 20;
        const key = `${row},${column}`;
        if (!blocks.has(key)) blocks.set(key, getGridWindow(summary.documentId, row, 100, column, 20));
        const block = await blocks.get(key)!;
        const input = block.rows.find(r => r.sourceRow === cell.row)?.inputs?.[cell.column - block.columnStart];
        return input ?? await getSheetCell(summary.documentId, cell.row, cell.column);
      });
      if (token !== formulaOperation.current || formulaContext.current.readOnly) return;
      publishSelection({ anchor: { row: proposal.range.startRow, column: proposal.range.startColumn }, focus: { row: proposal.range.endRow, column: proposal.range.endColumn }, mode: "cells" });
      setSumDestination(cellAddress(proposal.target));
      setAutoSum({ ...proposal, revision: summary.revision });
    } finally { setSumWorking(false); }
  };

  const confirmAutoSum = async () => {
    if (!autoSum || readOnly || sumWorking) return;
    const target = parseCellAddress(sumDestination);
    if (!target) { setSumError("Escribe un destino válido, por ejemplo D1."); return; }
    if (rangeContains(autoSum.range, target)) { setSumError("El destino debe quedar fuera del rango para evitar una referencia circular."); return; }
    if (target.row > rowCount || target.column > columnCount) { setSumError("Elige una celda existente o contigua a la hoja, o añade filas o columnas antes de insertar."); return; }
    const revision = autoSum.revision;
    const token = ++formulaOperation.current;
    setSumWorking(true); setSumError(null);
    try {
      const info = await getSheetCell(summary.documentId, target.row, target.column);
      if (token !== formulaOperation.current || formulaContext.current.readOnly || formulaContext.current.revision !== revision) return;
      if (info.source || info.image) { setSumError(`${cellAddress(target)} ya tiene contenido. Elige una celda vacía.`); return; }
      await onApplyEdit({ kind: "setSheetCells", cells: [{ ...target, value: autoSum.formula }] }, { documentId: summary.documentId, revision });
      setAutoSum(null);
      publishSelection({ anchor: target, focus: target, mode: "cells" });
    } catch (error) { setSumError(String(error)); }
    finally { setSumWorking(false); }
  };

  const formatSelection = async (patch: StylePatch) => {
    if (!isSheet || readOnly) return;
    const range = normalizeSelection(selection);
    if ((editing || pendingEdit.current) && (summary.sortCount > 0 || summary.filtersActive)) {
      await commitEdit();
      throw new Error("La edición se guardó. Selecciona de nuevo las celdas para dar formato en esta vista.");
    }
    await commitEdit();
    const current = await getSessionSummary(summary.documentId);
    await onApplyEdit({ kind: "formatCells", range, patch }, { documentId: summary.documentId, revision: current.revision });
  };
  useEffect(() => {
    if (!onStyleSummaryChange) return;
    onStyleSummaryChange(null);
    if (!isSheet) return;
    let alive = true;
    void getStyleSummary(summary.documentId, normalizeSelection(selection), summary.revision)
      .then(value => { if (alive) onStyleSummaryChange(value); })
      .catch(error => { if (alive) onError(String(error)); });
    return () => { alive = false; };
  }, [isSheet, summary.documentId, summary.revision, selection, onStyleSummaryChange]);

  const insertImage = async () => {
    await commitEdit();
    if (!isSheet) {
      if (onCreateImageProject && await ask("Images need a .tablune project. Create a project from this CSV?", { title: "Insert image", kind: "info" })) await onCreateImageProject(await sourceRowForView(selection.focus.row) ?? selection.focus.row, selection.focus.column);
      else if (!onCreateImageProject) onError("Create a project from this CSV to insert images.");
      return;
    }
    const target = { documentId: summary.documentId, revision: (await getSessionSummary(summary.documentId)).revision };
    const column = selection.focus.column;
    const row = await sourceRowForView(selection.focus.row);
    if (row === null) return;
    const path = await open({ title: "Insert image", multiple: false, filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg"] }] });
    if (typeof path !== "string") return;
    const image = await importCellImage(summary.documentId, path);
    await onApplyEdit({ kind: "setSheetCells", cells: [{ row, column, value: image.name, image, literal: true }] }, target);
  };
  const updatePreviewImage = async (image: CellImage | null) => {
    if (!imagePreview) return;
    await onApplyEdit({ kind: "setSheetCells", cells: [{ row: imagePreview.row, column: imagePreview.column, value: image?.name ?? "", image, literal: true }] }, { documentId: summary.documentId, revision: previewRevision.current });
    setImagePreview(null);
    viewportRef.current?.focus({ preventScroll: true });
  };
  const copySelection = async () => {
    const copyRange=normalizeSelection(selection);
    if(merges.some(m=>intersectsRange(copyRange,m)&&!enclosesRange(copyRange,m)))throw new Error("Selecciona las combinaciones completas antes de copiar");
    const { matrix, inputs } = await fetchSelectionMatrix();
    const text = encodeClipboardMatrix(matrix);
    const imageIds = [...new Set(inputs.flat().flatMap(cell => cell.image ? [cell.image.assetId] : []))];
    if (imageIds.length || internalClipboard?.inputs.flat().some(cell => cell.image)) await copyImageAssets(summary.documentId, imageIds);
    const generationBefore = isSheet ? await clipboardGeneration().catch(() => null) : null;
    const marker = isSheet && generationBefore === null ? await writeMarkedClipboard(text) : null;
    if (!marker) await writeClipboard(text);
    internalClipboard = isSheet
      ? {
          documentId: summary.documentId,
          text,
          generation: await clipboardGeneration().catch(() => null),
          inputs,
          marker,
          merges: merges.filter(m=>intersectsRange(normalizeSelection(selection),m)).map(m=>({startRow:m.startRow-normalizeSelection(selection).startRow,endRow:m.endRow-normalizeSelection(selection).startRow,startColumn:m.startColumn-normalizeSelection(selection).startColumn,endColumn:m.endColumn-normalizeSelection(selection).startColumn})),
        }
      : null;
  };

  const clearSelection = async () => {
    const range = normalizeSelection(selection);
    if(merges.some(m=>intersectsRange(range,m)&&!enclosesRange(range,m)))throw new Error("Selecciona las combinaciones completas antes de borrar");
    const { sourceRows } = await fetchSelectionMatrix();
    const cells = sourceRows.flatMap((row) =>
      Array.from(
        { length: range.endColumn - range.startColumn + 1 },
        (_, offset) => ({
          row,
          column: range.startColumn + offset,
          value: "",
        }),
      ),
    );
    if (cells.length) await onApplyEdit({ kind: "setCells", cells });
  };

  const cutSelection = async () => {
    await copySelection();
    await clearSelection();
  };

  const pasteSelection = async (valuesOnly = false) => {
    await pendingEdit.current;
    const pasteTarget = { documentId: summary.documentId, revision: summary.revision };
    const nativeText = await readNativeClipboard();
    if (nativeText == null && !navigator.clipboard?.readText)
      throw new Error("Clipboard reading is unavailable.");
    const text = nativeText ?? (await navigator.clipboard.readText());
    const generation = isSheet
      ? await clipboardGeneration().catch(() => null)
      : null;
    const copied =
      !valuesOnly &&
      isSheet &&
      internalClipboard != null &&
      internalClipboard.text === text &&
      ((generation !== null && generation === internalClipboard.generation) || (generation === null && await clipboardHasMarker(internalClipboard.marker)))
        ? internalClipboard
        : null;
    const imageIds = [...new Set(copied?.inputs.flat().flatMap(cell => cell.image ? [cell.image.assetId] : []) ?? [])];
    if (imageIds.length) await pasteImageAssets(summary.documentId, imageIds);
    const matrix = parseClipboardMatrix(text);
    if (!matrix.length) return;
    const range = normalizeSelection(selection);
    const scalarFill = matrix.length === 1 && matrix[0].length === 1;
    const rowAmount = scalarFill
      ? range.endRow - range.startRow + 1
      : matrix.length;
    const columnAmount = scalarFill
      ? range.endColumn - range.startColumn + 1
      : Math.max(...matrix.map((row) => row.length));
    const cells: SheetCellInput[] = [];
    const shifts: { source: string; rowDelta: number; columnDelta: number }[] =
      [];
    const shiftIndexes: number[] = [];
    for (let rowOffset = 0; rowOffset < rowAmount; rowOffset += 1) {
      const sourceRow = await sourceRowForView(range.startRow + rowOffset);
      if (sourceRow === null) continue;
      for (
        let columnOffset = 0;
        columnOffset < columnAmount;
        columnOffset += 1
      ) {
        if(scalarFill){const m=mergeAt(merges,{row:sourceRow,column:range.startColumn+columnOffset});if(m&&(sourceRow!==m.startRow||range.startColumn+columnOffset!==m.startColumn))continue;}
        const original =
          copied?.inputs[scalarFill ? 0 : rowOffset]?.[
            scalarFill ? 0 : columnOffset
          ];
        if (original?.formula) {
          shiftIndexes.push(cells.length);
          shifts.push({
            source: original.source,
            rowDelta: sourceRow - original.row,
            columnDelta: range.startColumn + columnOffset - original.column,
          });
        }
        cells.push({
          literal: isSheet && !original?.formula && !original?.escaped,
          cellType: original?.cellType,
          image: original?.image,
          style: original ? original.style ?? {} : undefined,
          row: sourceRow,
          column: range.startColumn + columnOffset,
          value:
            original?.source ??
            (scalarFill
              ? matrix[0][0]
              : (matrix[rowOffset]?.[columnOffset] ?? "")),
        });
      }
    }
    if (shifts.length) {
      const translated = await shiftSheetFormulas(shifts);
      shiftIndexes.forEach((index, i) => {
        cells[index].value = translated[i];
      });
    }
    if (cells.length) {
      const pasteRange={startRow:range.startRow,startColumn:range.startColumn,endRow:range.startRow+rowAmount-1,endColumn:range.startColumn+columnAmount-1};
      if(merges.some(m=>intersectsRange(pasteRange,m)&&!enclosesRange(pasteRange,m)))throw new Error("El pegado corta una combinación existente");
      const command: EditCommand = copied && !scalarFill && ((copied.merges??[]).length>0||merges.some(m=>intersectsRange(pasteRange,m))) ? {kind:"pasteMergedCells",cells,range:pasteRange,merges:(copied.merges??[]).map(m=>({startRow:m.startRow+range.startRow,endRow:m.endRow+range.startRow,startColumn:m.startColumn+range.startColumn,endColumn:m.endColumn+range.startColumn}))} : { kind: isSheet ? "setSheetCells" : "setCells", cells };
      if (imageIds.length) await onApplyEdit(command, pasteTarget);
      else await onApplyEdit(command);
    }
  };

  useEffect(() => {
    const handleCommand = (event: Event) => {
      const detail = (
        event as CustomEvent<string | { command: string; documentId: number; functionName?: string; patch?: StylePatch }>
      ).detail;
      if (
        typeof detail !== "string" &&
        detail.documentId !== summary.documentId
      )
        return;
      const command = typeof detail === "string" ? detail : detail.command;
      if (readOnly && command !== "copy") return;
      if (command === "resetGridSizing") {
        void submitSizing({ kind: "resetGridSizing" }).catch((reason) => onError(String(reason)));
        return;
      }
      const operation = ["merge","center","split"].includes(command) ? async()=>{
        await commitEdit(); const current=await getSessionSummary(summary.documentId);
        await onApplyEdit(command==="split"?{kind:"unmergeCells",range:normalizeSelection(selection)}:{kind:"mergeCells",range:normalizeSelection(selection),center:command==="center"},{documentId:summary.documentId,revision:current.revision});
      } :
        command === "format" && typeof detail !== "string" && detail.patch ? () => {
          const task = formatQueue.current.catch(() => {}).then(() => formatSelection(detail.patch!));
          formatQueue.current = task;
          pendingCellEdits.set(task, summary.projectId != null ? `project:${summary.projectId}` : `csv:${summary.documentId}`);
          void task.finally(() => pendingCellEdits.delete(task)).catch(() => {});
          return task;
        } :
        command === "autoSum" ? prepareAutoSum : command === "insertFunction" ? () => insertFunction(typeof detail === "string" ? "" : detail.functionName ?? "") : command === "insertImage" ? insertImage : command === "copy"
          ? copySelection
          : command === "cut"
            ? cutSelection
            : () => pasteSelection(command === "pasteValues");
      void operation().catch((reason) => onError(String(reason)));
    };
    document.addEventListener("tablune-grid-command", handleCommand);
    return () =>
      document.removeEventListener("tablune-grid-command", handleCommand);
  });

  useEffect(() => {
    if (!reveal) return;
    const next = { row: Math.max(0, reveal.viewRow), column: reveal.column };
    publishSelection({ anchor: next, focus: next, mode: "cells" });
    const viewport = viewportRef.current;
    if (viewport) {
      viewport.scrollTo({
        top: Math.max(
          0,
          COLUMN_HEADER_HEIGHT +
            rowMetrics.offsetAt(next.row) -
            viewport.clientHeight / 2,
        ),
        left: Math.max(
          0,
          ROW_HEADER_WIDTH +
            columnMetrics.offsetAt(next.column) -
            viewport.clientWidth / 2,
        ),
        behavior: "smooth",
      });
      window.setTimeout(() => void loadVisibleWindow(), 180);
    }
  }, [columnMetrics, loadVisibleWindow, publishSelection, reveal, rowMetrics]);

  const keepCellVisible = (cell: CellCoordinate) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const visibleOffset = (
      offset: number,
      size: number,
      scroll: number,
      available: number,
    ) => {
      if (available <= 0) return scroll;
      if (offset < scroll || size > available) return offset;
      if (offset + size > scroll + available) return offset + size - available;
      return scroll;
    };
    // Headers stay fixed while cell coordinates include zoom and custom sizes.
    viewport.scrollLeft = visibleOffset(
      columnMetrics.offsetAt(cell.column),
      columnMetrics.sizeAt(cell.column),
      viewport.scrollLeft,
      viewport.clientWidth - ROW_HEADER_WIDTH,
    );
    viewport.scrollTop = visibleOffset(
      rowMetrics.offsetAt(cell.row),
      rowMetrics.sizeAt(cell.row),
      viewport.scrollTop,
      viewport.clientHeight - COLUMN_HEADER_HEIGHT,
    );
  };

  const moveSelection = (key: string, extend: boolean) => {
    const next = { ...selection.focus };
    const merged=mergeAt(merges,next);
    if(merged){if(key==="ArrowDown")next.row=merged.endRow;if(key==="ArrowRight"||(key==="Tab"&&!extend))next.column=merged.endColumn;}
    if (key === "ArrowUp") next.row = Math.max(0, next.row - 1);
    else if (key === "ArrowDown") next.row = Math.min(rowCount - 1, next.row + 1);
    else if (key === "ArrowLeft") next.column = Math.max(0, next.column - 1);
    else if (key === "ArrowRight") next.column = Math.min(columnCount - 1, next.column + 1);
    else if (key === "Tab")
      next.column = Math.max(0, Math.min(columnCount - 1, next.column + (extend ? -1 : 1)));
    else return false;
    publishSelection({
      anchor: extend && key !== "Tab" ? selection.anchor : next,
      focus: next,
      mode: "cells",
    });
    keepCellVisible(next);
    return true;
  };

  const commitAndMove = (key: "Enter" | "Tab", backwards: boolean) => {
    const target = editingRef.current;
    if (!target) return;
    void commitEdit().catch((reason) => onError(String(reason)));
    if (!target.header) {
      if (key === "Enter") moveSelection(backwards ? "ArrowUp" : "ArrowDown", false);
      else moveSelection("Tab", backwards);
    }
    viewportRef.current?.focus({ preventScroll: true });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (editing || event.target !== event.currentTarget) return;
    if (resizeState && event.key === "Escape") {
      event.preventDefault();
      setResizeState(null);
      setResizeHover(null);
      if (event.currentTarget.hasPointerCapture?.(resizeState.pointerId)) {
        event.currentTarget.releasePointerCapture(resizeState.pointerId);
      }
      return;
    }
    if (fillDrag.current) {
      if (event.key === "Escape") cancelFillDrag();
      // Preserve native modifier state so Alt can be used when releasing the handle.
      if (event.key !== "Alt") event.preventDefault();
      return;
    }
    const modifier = event.metaKey || event.ctrlKey;
    if (modifier && event.key.toLowerCase() === "c") {
      event.preventDefault();
      void copySelection().catch((reason) => onError(String(reason)));
      return;
    }
    if (
      readOnly &&
      ((modifier && ["x", "v"].includes(event.key.toLowerCase())) ||
        ["Enter", "F2", "Delete", "Backspace"].includes(event.key) ||
        (event.key.length === 1 && !modifier && !event.altKey))
    ) {
      event.preventDefault();
      return;
    }
    if (modifier && event.key.toLowerCase() === "x") {
      event.preventDefault();
      void cutSelection().catch((reason) => onError(String(reason)));
      return;
    }
    if (modifier && event.key.toLowerCase() === "v") {
      event.preventDefault();
      void pasteSelection(event.shiftKey).catch((reason) =>
        onError(String(reason)),
      );
      return;
    }
    if (modifier && event.key.toLowerCase() === "a") {
      event.preventDefault();
      selectAllStage.current = (selectAllStage.current + 1) % 2;
      publishSelection({
        anchor: { row: 0, column: 0 },
        focus: {
          row: Math.max(
            0,
            (selectAllStage.current ? summary.visibleRowCount : rowCount) - 1,
          ),
          column: Math.max(
            0,
            (selectAllStage.current ? summary.columnCount : columnCount) - 1,
          ),
        },
        mode: "cells",
      });
      return;
    }
    if (moveSelection(event.key, event.shiftKey)) {
      event.preventDefault();
      return;
    }
    if (event.key === "Enter" || event.key === "F2") {
      event.preventDefault();
      void beginEditing({ ...selection.focus, mode: "cells" });
      return;
    } else if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      void clearSelection().catch((reason) => onError(String(reason)));
      return;
    } else if (event.key.length === 1 && !modifier && !event.altKey) {
      event.preventDefault();
      const startTyping = (sourceRow: number | null) => {
        if (sourceRow === null) return;
        setDraft(event.key);
        setEditing({
          viewRow: selection.focus.row,
          sourceRow,
          column: selection.focus.column,
          header: false,
          mode: "entry",
        });
      };
      const sourceRow = knownSourceRowForView(selection.focus.row);
      if (sourceRow !== null) startTyping(sourceRow);
      else void sourceRowForView(selection.focus.row)
        .then(startTyping)
        .catch((reason) => onError(String(reason)));
      return;
    }
  };

  const runContextOperation = async (
    operation: "insertRow" | "deleteRow" | "insertColumn" | "deleteColumn",
  ) => {
    if (readOnly) return;
    const range = normalizeSelection(selection);
    setContextMenu(null);
    if (
      (summary.filtersActive || summary.sortCount > 0) &&
      operation.includes("Row")
    ) {
      onError("Clear sorting and filters before changing whole rows.");
      return;
    }
    const headerOffset = Number(summary.headerEnabled);
    if (operation === "insertRow")
      await onApplyEdit({
        kind: "insertRows",
        index: range.startRow + headerOffset,
        count: range.endRow - range.startRow + 1,
      });
    if (operation === "deleteRow")
      await onApplyEdit({
        kind: "deleteRows",
        index: range.startRow + headerOffset,
        count: range.endRow - range.startRow + 1,
      });
    if (operation === "insertColumn")
      await onApplyEdit({
        kind: "insertColumns",
        index: range.startColumn,
        count: range.endColumn - range.startColumn + 1,
      });
    if (operation === "deleteColumn")
      await onApplyEdit({
        kind: "deleteColumns",
        index: range.startColumn,
        count: range.endColumn - range.startColumn + 1,
      });
  };

  useEffect(() => {
    if (!isSheet || editing) return;
    let alive = true;
    void sourceRowForView(selection.focus.row)
      .then((row) =>
        row === null
          ? null
          : getSheetCell(summary.documentId, row, selection.focus.column),
      )
      .then((info) => {
        if (alive) setActiveCell({ focus: selection.focus, viewRevision: summary.viewRevision, info });
      })
      .catch((reason) => onError(String(reason)));
    return () => {
      alive = false;
    };
  }, [
    isSheet,
    editing,
    summary.documentId,
    summary.revision,
    summary.viewRevision,
    summary.calculationRevision,
    selection.focus.row,
    selection.focus.column,
    windowData,
  ]);
  const changeType = async (cellType: CellType) => {
    await pendingEdit.current;
    const range = normalizeSelection(selection);
    const cells: CellCoordinate[] = [];
    for (let row = range.startRow; row <= range.endRow; row++) {
      const sourceRow = await sourceRowForView(row);
      if (sourceRow === null) continue;
      for (let column = range.startColumn; column <= range.endColumn; column++)
        cells.push({ row: sourceRow, column });
    }
    await onApplyEdit({ kind: "setCellTypes", cells, cellType });
  };
  const insertReference = (target: GridTarget) => {
    const drag = referenceDrag.current;
    if (!drag || target.mode !== "cells") return;
    const sourceRow = cachedRow(target.row)?.sourceRow ?? target.row;
    const a = `${columnName(drag.anchor.column)}${drag.anchor.row + 1}`;
    const b = `${columnName(target.column)}${sourceRow + 1}`;
    const reference = a === b ? a : `cells("${a}:${b}")`;
    setDraft(
      drag.base.slice(0, drag.start) + reference + drag.base.slice(drag.end),
    );
  };
  return (
    <div className="sheet-grid">
      {imagePreview?.image && <ImagePreview info={imagePreview} documentId={summary.documentId} readOnly={readOnly}
        onClose={() => { setImagePreview(null); viewportRef.current?.focus({ preventScroll: true }); }}
        onSave={updatePreviewImage} onError={onError} />}
      {autoSum && <section className="autosum-proposal" aria-label="Propuesta de Autosuma">
        <strong>Autosuma</strong><code>{autoSum.formula}</code>
        <label>Destino <input aria-label="Destino de Autosuma" value={sumDestination} disabled={sumWorking} onChange={e => { setSumDestination(e.target.value); setSumError(null); }} /></label>
        <button disabled={readOnly || sumWorking} onClick={() => void confirmAutoSum()}>Insertar suma</button>
        <button disabled={sumWorking} onClick={() => setAutoSum(null)}>Cancelar</button>
        <span className="autosum-hint">Revisa el rango resaltado. El texto y las celdas vacías pueden producir un error.</span>
        {sumError && <span role="alert">{sumError}</span>}
      </section>}
      {isSheet && (
        <div className="formula-toolbar">
          <output className="cell-address" aria-label="Cell address">
            {columnName(editing?.column ?? selection.focus.column)}
            {(editing?.sourceRow ?? activeInfo?.row ?? selection.focus.row) + 1}
          </output>
          <span className="formula-symbol">ƒx</span>
          <FormulaInput
            inputRef={formulaBarRef}
            appliedCode={appliedFunctions}
            onComplete={setDraft}
            aria-label="Formula bar"
            disabled={readOnly || (!editing && knownSourceRowForView(selection.focus.row) === null && !activeInfo)}
            readOnly={!!activeInfo?.image && !editing}
            value={editing ? draft : (activeInfo?.source ?? "")}
            onFocus={() => {
              if (!editing) {
                const sourceRow = knownSourceRowForView(selection.focus.row) ?? activeInfo?.row;
                if (sourceRow === undefined) return;
                const currentInfo = activeInfo?.row === sourceRow && activeInfo.column === selection.focus.column ? activeInfo : null;
                if (currentInfo?.image) return;
                const cached = cachedRow(selection.focus.row)?.inputs?.[selection.focus.column - (windowData?.columnStart ?? 0)];
                setDraft(currentInfo?.source ?? cached?.source ?? getCell(selection.focus.row, selection.focus.column));
                setEditing({
                  viewRow: selection.focus.row,
                  sourceRow,
                  column: selection.focus.column,
                  header: false,
                  mode: "edit",
                });
              } else setEditing({ ...editing, mode: "edit" });
              setBarEditing(true);
            }}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={(event) => {
              if ((event.relatedTarget as HTMLElement | null)?.closest?.("[data-formula-tools]")) return;
              if (!referenceDrag.current)
                void commitEdit().catch((reason) => onError(String(reason)));
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                event.stopPropagation();
                commitAndMove(event.key, event.shiftKey);
              }
              if (event.key === "Escape") {
                setEditing(null);
                setBarEditing(false);
                viewportRef.current?.focus({ preventScroll: true });
              }
            }}
          />
          <select
            aria-label="Cell type"
            value={activeInfo?.cellType ?? "auto"}
            disabled={readOnly || !!activeInfo?.image}
            onChange={(event) =>
              void changeType(event.target.value as CellType).catch((reason) =>
                onError(String(reason)),
              )
            }
          >
            <option value="auto">Auto</option>
            <option value="text">Text</option>
            <option value="number">Number</option>
            <option value="boolean">Boolean</option>
          </select>
          <button
            disabled={readOnly}
            title="Paste values (Cmd/Ctrl+Shift+V)"
            onClick={() =>
              void pasteSelection(true).catch((reason) =>
                onError(String(reason)),
              )
            }
          >
            Paste values
          </button>
        </div>
      )}
      {isSheet && activeInfo?.error && (
        <div className="cell-error-detail" role="status">
          {activeInfo.error.code} {activeInfo.error.message}
        </div>
      )}
      {isSheet && activeInfo?.pending && !activeInfo.error && (
        <div className="cell-pending-detail" role="status">
          {activeInfo.display === "…"
            ? "Sin resultado · Recalcula para evaluar esta fórmula"
            : "Resultado anterior · requiere cálculo"}
        </div>
      )}
      <div
        ref={viewportRef}
        className="grid-viewport"
        aria-readonly={readOnly}
        title={fillHover ? "Arrastra para rellenar. Mantén Alt (⌥) para cambiar entre copiar y continuar la serie." : undefined}
        tabIndex={0}
        onScroll={() => {
          if (fillDrag.current && fillScrollFrame.current === null) previewFillDrag(fillDrag.current);
          draw();
          void loadVisibleWindow();
          setContextMenu(null);
          if (onViewportChange && viewportFrame.current === null) {
            viewportFrame.current = window.requestAnimationFrame(() => {
              viewportFrame.current = null;
              const viewport = viewportRef.current;
              if (viewport)
                onViewportChange({
                  scrollTop: viewport.scrollTop,
                  scrollLeft: viewport.scrollLeft,
                });
            });
          }
        }}
        onKeyDown={handleKeyDown}
        style={{
          cursor:
            resizeState?.axis === "column" || resizeHover === "column"
              ? "col-resize"
              : resizeState?.axis === "row" || resizeHover === "row"
                ? "row-resize"
                : fillHover ? "crosshair" : undefined,
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          if ((event.target as HTMLElement).closest("input, button, [role='menu']")) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          if (
            event.clientX - bounds.left >= event.currentTarget.clientWidth ||
            event.clientY - bounds.top >= event.currentTarget.clientHeight
          ) return; // Leave native scrollbar interaction to the browser.
          setContextMenu(null);
          if (fillDrag.current || resizeState) return;
          if (overFillHandle(event)) {
            event.preventDefault();
            if (pendingEdit.current) return;
            const origin = { clientX: event.clientX, clientY: event.clientY };
            fillDrag.current = {
              pointerId: event.pointerId, origin, pointer: origin, source: selectedRange, selection,
            };
            dragAnchor.current = null;
            setResizeHover(null);
            setFillHover(true);
            event.currentTarget.focus({ preventScroll: true });
            event.currentTarget.setPointerCapture?.(event.pointerId);
            return;
          }
          if (isSheet && editing && draft.startsWith("=")) {
            const target = targetFromPointer(event);
            if (target?.mode === "cells") {
              event.preventDefault();
              const input = barEditing
                ? formulaBarRef.current
                : cellEditorRef.current;
              referenceDrag.current = {
                anchor: {
                  row: cachedRow(target.row)?.sourceRow ?? target.row,
                  column: target.column,
                },
                base: draft,
                start: input?.selectionStart ?? draft.length,
                end: input?.selectionEnd ?? draft.length,
              };
              event.currentTarget.setPointerCapture?.(event.pointerId);
              insertReference(target);
              return;
            }
          }
          const resizeTarget = resizeTargetFromPointer(event);
          if (resizeTarget) {
            event.preventDefault();
            if (pendingResize) return;
            event.currentTarget.focus({ preventScroll: true });
            event.currentTarget.setPointerCapture?.(event.pointerId);
            const { axis, index } = resizeTarget;
            const horizontal = axis === "column";
            const metrics = horizontal ? columnMetrics : rowMetrics;
            const startClientPosition = horizontal ? event.clientX : event.clientY;
            const anchor = horizontal ? selection.anchor.column : selection.anchor.row;
            const focus = horizontal ? selection.focus.column : selection.focus.row;
            const first = Math.max(0, Math.min(anchor, focus));
            const last = Math.min(metrics.count - 1, Math.max(anchor, focus));
            const inSelection = selection.mode === (horizontal ? "columns" : "rows") && index >= first && index <= last;
            const start = inSelection ? first : index;
            const end = inSelection ? last : index;
            const baselineSizes = [];
            let smallest = Infinity;
            let largest = 0;
            for (let member = start; member <= end; member += 1) {
              const size = Math.round(metrics.sizeAt(member) / zoom);
              baselineSizes.push(size);
              smallest = Math.min(smallest, size);
              largest = Math.max(largest, size);
            }
            const minimum = horizontal ? MIN_COLUMN_WIDTH : MIN_ROW_HEIGHT;
            const maximum = horizontal ? MAX_COLUMN_WIDTH : MAX_ROW_HEIGHT;
            dragAnchor.current = null;
            setResizeState({
              axis,
              start,
              pointerId: event.pointerId,
              startClientPosition,
              baselineSizes,
              // The dragged edge moves with the combined span up to that header.
              referenceSpan: metrics.rangeSize(start, index + 1),
              minimumScale: Math.min(1, minimum / smallest),
              maximumScale: Math.max(1, maximum / largest),
              scale: 1,
              viewRevision: summary.viewRevision,
            });
            setResizeHover(axis);
            return;
          }
          const viewport = viewportRef.current;
          if (viewport) {
            const rect = viewport.getBoundingClientRect();
            const absoluteX = event.clientX - rect.left + viewport.scrollLeft;
            const localY = event.clientY - rect.top;
            const columnOffset = absoluteX - ROW_HEADER_WIDTH;
            const column = columnMetrics.indexAt(columnOffset);
            const withinColumn = columnOffset - columnMetrics.offsetAt(column);
            if (
              localY < COLUMN_HEADER_HEIGHT &&
              event.clientX - rect.left >= ROW_HEADER_WIDTH &&
              withinColumn >= columnMetrics.sizeAt(column) - 24 * zoom
            ) {
              if (!readOnly) onHeaderSort(column);
              return;
            }
          }
          const target = targetFromPointer(event);
          if (!target) return;
          // Own keyboard focus after a canvas/spacer click, without letting the
          // browser reposition the scroller around its large content element.
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          dragAnchor.current = target;
          publishSelection(rangeForTarget(target, event.shiftKey));
        }}
        onPointerMove={(event) => {
          const drag = fillDrag.current;
          if (drag) {
            if (drag.pointerId !== event.pointerId) return;
            drag.pointer = { clientX: event.clientX, clientY: event.clientY };
            previewFillDrag(drag);
            if (fillScrollFrame.current === null && hasFillMovement(drag, event)) {
              fillScrollFrame.current = window.requestAnimationFrame(() => viewportCallbacks.current.scrollFillDrag());
            }
            return;
          }
          if (referenceDrag.current && event.buttons === 1) {
            const target = targetFromPointer(event);
            if (target) insertReference(target);
            return;
          }
          if (resizeState) {
            if (event.pointerId !== resizeState.pointerId) return;
            const scale = resizeScaleAtPointer(resizeState, event);
            if (scale !== resizeState.scale) setResizeState({ ...resizeState, scale });
            return;
          }
          if (event.buttons !== 1) {
            setResizeHover(resizeTargetFromPointer(event)?.axis ?? null);
            setFillHover(overFillHandle(event));
            return;
          }
          if (!dragAnchor.current || event.buttons !== 1) return;
          const target = targetFromPointer(event);
          if (!target) return;
          const anchor = dragAnchor.current;
          publishSelection(
            rangeForTarget({ ...target, mode: anchor.mode }, true),
          );
        }}
        onPointerUp={(event) => {
          const drag = fillDrag.current;
          if (drag) {
            if (drag.pointerId !== event.pointerId) return;
            const range = fillRangeAtPointer(drag, event);
            cancelFillDrag();
            if (range && !readOnly && !pendingEdit.current) applyFill(drag, range, event.altKey);
            return;
          }
          if (referenceDrag.current) {
            referenceDrag.current = null;
            if (event.currentTarget.hasPointerCapture?.(event.pointerId))
              event.currentTarget.releasePointerCapture(event.pointerId);
            const input = barEditing
              ? formulaBarRef.current
              : cellEditorRef.current;
            input?.focus();
            input?.setSelectionRange(draft.length, draft.length);
            return;
          }
          dragAnchor.current = null;
          if (!resizeState || resizeState.pointerId !== event.pointerId) return;
          setResizeState(null);
          if (event.currentTarget.hasPointerCapture?.(resizeState.pointerId)) {
            event.currentTarget.releasePointerCapture(resizeState.pointerId);
          }
          setResizeHover(resizeTargetFromPointer(event)?.axis ?? null);
          const { axis, viewRevision } = resizeState;
          const sizes = resizedDimensions(resizeState, resizeScaleAtPointer(resizeState, event));
          const changes = Object.entries(sizes).map(([index, size]) => ({ index: Number(index), size }));
          if (changes.length === 0) return;
          const preview = { axis, sizes };
          setPendingResize(preview);
          void submitSizing({ kind: "resizeGrid", axis, sizes: changes, viewRevision })
            .catch((reason) => onError(String(reason)))
            .finally(() => setPendingResize(current => current === preview ? null : current));
        }}
        onPointerCancel={(event) => {
          if (fillDrag.current && fillDrag.current.pointerId === event.pointerId) cancelFillDrag();
          dragAnchor.current = null;
          setResizeState(null);
          setResizeHover(null);
        }}
        onLostPointerCapture={(event) => {
          if (fillDrag.current && fillDrag.current.pointerId === event.pointerId) cancelFillDrag();
          if (resizeState && resizeState.pointerId === event.pointerId) {
            setResizeState(null);
            setResizeHover(null);
          }
        }}
        onPointerLeave={() => {
          if (!resizeState) setResizeHover(null);
          if (!fillDrag.current) setFillHover(false);
        }}
        onDoubleClick={(event) => {
          if ((event.target as HTMLElement).closest("input, button, [role='menu']")) return;
          if (overFillHandle(event)) return;
          const resizeTarget = resizeTargetFromPointer(event);
          if (resizeTarget) {
            event.preventDefault();
            if (!pendingResize) void autoFit(resizeTarget).catch((reason) => onError(String(reason)));
            return;
          }
          const target = targetFromPointer(event);
          if (target && !readOnly) void beginEditing(target);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          const target = targetFromPointer(event);
          if (target) publishSelection(rangeForTarget(target, false));
          if (readOnly) {
            setContextMenu(null);
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          setContextMenu({
            x: event.clientX - rect.left + event.currentTarget.scrollLeft,
            y: event.clientY - rect.top + event.currentTarget.scrollTop,
          });
        }}
      >
        <div
          data-testid="grid-spacer"
          style={{ width: totalWidth, height: totalHeight }}
        />
        <canvas ref={canvasRef} className="grid-canvas" aria-hidden="true" />
        {editing && !barEditing && (
          <input
            ref={cellEditorRef}
            className="cell-editor"
            autoFocus
            value={draft}
            aria-label={editing.header ? "Edit column header" : "Edit cell"}
            style={{
              fontSize: 13 * zoom,
              padding: `0 ${7 * zoom}px`,
              left:
                ROW_HEADER_WIDTH + columnMetrics.offsetAt(editing.column) + 1,
              top: editing.header
                ? 1
                : COLUMN_HEADER_HEIGHT +
                  rowMetrics.offsetAt(editing.viewRow) +
                  1,
              width: columnMetrics.rangeSize(editing.column,(mergeAt(merges,{row:editing.viewRow,column:editing.column})?.endColumn??editing.column)+1) - 2,
              height:
                (editing.header
                  ? COLUMN_HEADER_HEIGHT
                  : rowMetrics.rangeSize(editing.viewRow,(mergeAt(merges,{row:editing.viewRow,column:editing.column})?.endRow??editing.viewRow)+1)) - 2,
            }}
            onChange={(event) => setDraft(event.target.value)}
            onDoubleClick={() => setEditing({ ...editing, mode: "edit" })}
            onBlur={(event) => {
              if ((event.relatedTarget as HTMLElement | null)?.closest?.("[data-formula-tools]")) return;
              if (!referenceDrag.current)
                void commitEdit().catch((reason) => onError(String(reason)));
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "F2") {
                event.preventDefault();
                setEditing({ ...editing, mode: "edit" });
                return;
              }
              if (editing.mode === "entry" && event.key.startsWith("Arrow")) {
                // Typing replaces the cell; arrows accept the value and resume
                // navigation. F2/double-click retain normal text-cursor editing.
                event.preventDefault();
                event.stopPropagation();
                void commitEdit().catch((reason) => onError(String(reason)));
                viewportRef.current?.focus({ preventScroll: true });
                moveSelection(event.key, event.shiftKey);
                return;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                event.stopPropagation();
                commitAndMove(event.key, event.shiftKey);
              }
              if (event.key === "Escape") {
                setEditing(null);
                viewportRef.current?.focus({ preventScroll: true });
              }
            }}
          />
        )}
        {contextMenu && (
          <div
            className="grid-context-menu"
            style={{ left: contextMenu.x, top: contextMenu.y }}
            role="menu"
          >
            <button disabled={readOnly} onClick={() => { setContextMenu(null); void insertImage().catch(reason => onError(String(reason))); }}>Insert image…</button>
            <button onClick={() => void runContextOperation("insertRow")}>
              Insert row
            </button>
            <button onClick={() => void runContextOperation("deleteRow")}>
              Delete row
            </button>
            <span />
            <button onClick={() => void runContextOperation("insertColumn")}>
              Insert column
            </button>
            <button onClick={() => void runContextOperation("deleteColumn")}>
              Delete column
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
