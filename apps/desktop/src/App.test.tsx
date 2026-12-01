// @vitest-environment jsdom

import { open, save } from "@tauri-apps/plugin-dialog";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./CsvWorkspace";
import { flushCellEdits } from "./CsvGrid";
import {
  applySessionEdit,
  closeSession,
  discardRecovery,
  duplicateSession,
  exitApplication,
  getWorkspaceSummary,
  newSession,
  openSession,
  recoveryAvailable,
  redoSession,
  reorderWorkspace,
  saveSession,
  setSessionView,
  undoSession,
} from "./ipc";
import type { DocumentSummary, EditCommand, GridViewportState, SelectionRange } from "./types";

const nativeWindow = vi.hoisted(() => ({
  closeHandler: null as null | ((event: { preventDefault: () => void }) => Promise<void>),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setTheme: vi.fn().mockResolvedValue(undefined),
    onCloseRequested: vi.fn(async (handler) => {
      nativeWindow.closeHandler = handler;
      return vi.fn();
    }),
  }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  ask: vi.fn(),
  open: vi.fn(),
  save: vi.fn(),
}));

vi.mock("./ipc", () => ({
  applySessionEdit: vi.fn(),
  closeSession: vi.fn(),
  discardRecovery: vi.fn().mockResolvedValue(undefined),
  duplicateSession: vi.fn(),
  exitApplication: vi.fn().mockResolvedValue(undefined),
  exportSessionView: vi.fn(),
  getSessionSummary: vi.fn(),
  getPythonJobs: vi.fn().mockResolvedValue([]),
  getPythonJob: vi.fn(),
  startProjectPythonJob: vi.fn(),
  acceptPythonJob: vi.fn(),
  getWorkspaceSummary: vi.fn(),
  newSession: vi.fn(),
  openSession: vi.fn(),
  recoveryAvailable: vi.fn(),
  redoSession: vi.fn(),
  renameSession: vi.fn(),
  reorderWorkspace: vi.fn(),
  restoreRecovery: vi.fn(),
  saveSession: vi.fn(),
  setSessionColumnType: vi.fn(),
  setSessionHeader: vi.fn(),
  setSessionView: vi.fn(),
  undoSession: vi.fn(),
  writeWorkspaceRecovery: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./RibbonHeader", () => ({
  default: (props: {
    documentName: string;
    error: string | null;
    onNew: () => void;
    onOpen: () => void;
    onUndo: () => void;
    onRedo: () => void;
    mutationsLocked?: boolean;
    canDuplicate: boolean;
    onDuplicate: () => void;
    hasCustomSizing: boolean;
    onResetCellSizing: () => void;
    onToggleExplorer: () => void;
    onPythonMacro: () => void;
    onClearView: () => void;
  }) => (
    <header>
      <span data-testid="active-name">{props.documentName}</span>
      {props.error && <span role="alert">{props.error}</span>}
      <button onClick={props.onNew}>New CSV</button>
      <button onClick={props.onOpen}>Open CSV</button>
      <button onClick={props.onUndo}>Undo</button>
      <button onClick={props.onRedo}>Redo</button>
      <button onClick={props.onDuplicate} disabled={!props.canDuplicate}>Duplicar</button>
      <button onClick={props.onResetCellSizing} disabled={!props.hasCustomSizing}>Reset Cell Size</button>
      <button onClick={props.onToggleExplorer} disabled={props.mutationsLocked}>Explore Panel</button>
      <button onClick={props.onPythonMacro} disabled={props.mutationsLocked}>Python Macro</button>
      <button onClick={props.onClearView}>Quitar filtros y ordenación</button>
    </header>
  ),
}));

vi.mock("./CsvGrid", () => ({
  flushCellEdits: vi.fn().mockResolvedValue(undefined),
  default: (props: {
    summary: DocumentSummary;
    initialSelection: SelectionRange;
    initialViewport: GridViewportState;
    readOnly?: boolean;
    onSelectionChange: (selection: SelectionRange) => void;
    onViewportChange: (viewport: GridViewportState) => void;
    onApplyEdit: (command: EditCommand) => Promise<void>;
  }) => {
    useEffect(() => {
      const reset = (event: Event) => {
        const { command, documentId } = (event as CustomEvent<{ command: string; documentId: number }>).detail;
        if (command === "resetGridSizing" && documentId === props.summary.documentId) {
          void props.onApplyEdit({ kind: "resetGridSizing" });
        }
      };
      document.addEventListener("tablune-grid-command", reset);
      return () => document.removeEventListener("tablune-grid-command", reset);
    }, [props.onApplyEdit, props.summary.documentId]);
    return (
    <div
      data-testid="grid"
      data-document-id={props.summary.documentId}
      data-selection-row={props.initialSelection.focus.row}
      data-scroll-top={props.initialViewport.scrollTop}
      data-column-width={props.summary.gridSizing?.columnWidths[2] ?? ""}
      data-row-height={props.summary.gridSizing?.rowHeights[7] ?? ""}
      data-read-only={String(Boolean(props.readOnly))}
    >
      <button onClick={() => {
        props.onSelectionChange({ anchor: { row: 7, column: 2 }, focus: { row: 7, column: 2 }, mode: "cells" });
        props.onViewportChange({ scrollTop: 180, scrollLeft: 90 });
      }}>Set grid state</button>
      <button onClick={() => void props.onApplyEdit({ kind: "insertRows", index: 0, count: 1 })}>Insert rows from grid</button>
      <button onClick={() => void props.onApplyEdit({ kind: "insertColumns", index: 0, count: 1 })}>Insert columns from grid</button>
      <button onClick={() => void props.onApplyEdit({ kind: "setCells", cells: [{ row: 0, column: 0, value: "Edited" }] })}>Edit cell from grid</button>
    </div>
    );
  },
  normalizeSelection: () => ({ startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }),
}));
vi.mock("./SearchBar", () => ({ default: () => null }));
vi.mock("./ExplorerPanel", () => ({ default: () => <aside aria-label="Data explorer">Explorer</aside> }));
vi.mock("./PythonMacroDialog", () => ({
  default: (props: { onClose: () => void }) => (
    <aside aria-label="Python Macro">
      <button onClick={props.onClose}>Close Python Macro</button>
    </aside>
  ),
}));

const summary = (
  documentId: number,
  displayName: string,
  dirty = false,
  path: string | null = `/tmp/${displayName}`,
): DocumentSummary => ({
  documentId,
  path,
  displayName,
  delimiter: ",",
  lineEnding: "lf",
  revision: dirty ? 1 : 0,
  viewRevision: 0,
  dirty,
  rowCount: 1,
  columnCount: 1,
  visibleRowCount: 1,
  headerEnabled: false,
  headerSuggested: false,
  headerNames: ["A"],
  headerValues: [],
  canUndo: dirty,
  canRedo: false,
  filtersActive: false,
  sortCount: 0,
});

describe("App multidocument tabs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(flushCellEdits).mockResolvedValue(undefined);
    nativeWindow.closeHandler = null;
    vi.mocked(recoveryAvailable).mockResolvedValue(false);
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [summary(1, "first.csv")] });
    vi.mocked(open).mockResolvedValue(null);
    vi.mocked(save).mockResolvedValue(null);
  });

  afterEach(cleanup);

  it("renders only the visible managed workspace ribbon in the application header", async () => {
    const target = document.createElement("div");
    document.body.append(target);
    const props = { managed: true, documents: [summary(1, "One.csv")], selectedId: 1, ribbonTarget: target };
    const view = render(<App {...props} ribbonVisible />);
    await waitFor(() => expect(target.textContent).toContain("One.csv"));
    expect(view.container.querySelector("header")).toBeNull();
    view.rerender(<App {...props} ribbonVisible={false} />);
    expect(target.childElementCount).toBe(0);
    view.unmount();
    target.remove();
  });

  it("creates a new tab without closing the current document", async () => {
    vi.mocked(newSession).mockResolvedValue(summary(2, "Untitled.csv", false, null));
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });

    fireEvent.click(screen.getByRole("button", { name: "New CSV" }));

    await screen.findByRole("tab", { name: "Untitled.csv" });
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByTestId("grid").getAttribute("data-document-id")).toBe("2");
    expect(closeSession).not.toHaveBeenCalled();
  });

  it("duplicates beside the source without activating the new tab", async () => {
    const first = summary(1, "report.csv", true);
    const second = summary(2, "other.csv");
    const duplicate = summary(3, "report(1).csv", false, "/tmp/report(1).csv");
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [first, second] });
    vi.mocked(duplicateSession).mockResolvedValue({ documents: [first, duplicate, second] });
    render(<App />);
    await screen.findByRole("tab", { name: /report.csv/ });

    fireEvent.click(screen.getByRole("button", { name: "Duplicar" }));

    await screen.findByRole("tab", { name: "report(1).csv" });
    expect(duplicateSession).toHaveBeenCalledWith(1);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "report.csv●",
      "report(1).csv",
      "other.csv",
    ]);
    expect(screen.getByTestId("grid").getAttribute("data-document-id")).toBe("1");
    expect(saveSession).not.toHaveBeenCalled();
    expect(applySessionEdit).not.toHaveBeenCalled();
  });

  it("disables duplicate for an unsaved document and preserves tabs on failure", async () => {
    const untitled = summary(1, "Untitled.csv", false, null);
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [untitled] });
    render(<App />);
    await screen.findByRole("tab", { name: "Untitled.csv" });
    expect((screen.getByRole("button", { name: "Duplicar" }) as HTMLButtonElement).disabled).toBe(true);

    cleanup();
    const saved = summary(2, "saved.csv");
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [saved] });
    vi.mocked(duplicateSession).mockRejectedValue(new Error("permission denied"));
    render(<App />);
    await screen.findByRole("tab", { name: "saved.csv" });
    fireEvent.click(screen.getByRole("button", { name: "Duplicar" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("permission denied"));
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(screen.getByTestId("grid").getAttribute("data-document-id")).toBe("2");
  });

  it("keeps partial multi-open successes and activates the first one", async () => {
    vi.mocked(open).mockResolvedValue(["/tmp/second.csv", "/tmp/bad.csv", "/tmp/third.csv"]);
    vi.mocked(openSession).mockImplementation(async (path) => {
      if (path.endsWith("bad.csv")) throw new Error("cannot read file");
      return path.endsWith("second.csv") ? summary(2, "second.csv") : summary(3, "third.csv");
    });
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });

    fireEvent.click(screen.getByRole("button", { name: "Open CSV" }));

    await waitFor(() => expect(openSession).toHaveBeenCalledTimes(3));
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(screen.getByTestId("grid").getAttribute("data-document-id")).toBe("2");
    expect(screen.getByRole("alert").textContent).toContain("bad.csv: Error: cannot read file");
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ multiple: true }));
    expect(closeSession).not.toHaveBeenCalled();
  });

  it("activates an already-open path without duplicating its tab", async () => {
    const second = summary(2, "second.csv");
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [summary(1, "first.csv"), second] });
    vi.mocked(open).mockResolvedValue("/tmp/second.csv");
    vi.mocked(openSession).mockResolvedValue(second);
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });

    fireEvent.click(screen.getByRole("button", { name: "Open CSV" }));

    await waitFor(() => expect(screen.getByTestId("grid").getAttribute("data-document-id")).toBe("2"));
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });

  it("restores selection and viewport when returning to a tab", async () => {
    vi.mocked(getWorkspaceSummary).mockResolvedValue({
      documents: [{ ...summary(1, "first.csv"), gridSizing: { columnWidths: { 2: 240 }, rowHeights: {} } }, summary(2, "second.csv")],
    });
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });
    fireEvent.click(screen.getByRole("button", { name: "Set grid state" }));

    fireEvent.click(screen.getByRole("tab", { name: "second.csv" }));
    fireEvent.click(screen.getByRole("tab", { name: "first.csv" }));

    await waitFor(() => expect(screen.getByTestId("grid").getAttribute("data-selection-row")).toBe("7"));
    expect(screen.getByTestId("grid").getAttribute("data-scroll-top")).toBe("180");
    expect(screen.getByTestId("grid").getAttribute("data-column-width")).toBe("240");
  });

  it("resets sizing only for the active tab without editing CSV data", async () => {
    const gridSizing = { columnWidths: { 2: 240 }, rowHeights: { 7: 60 } };
    const second = summary(2, "second.csv");
    vi.mocked(getWorkspaceSummary).mockResolvedValue({
      documents: [{ ...summary(1, "first.csv"), gridSizing }, { ...second, gridSizing }],
    });
    vi.mocked(applySessionEdit).mockResolvedValue(second);
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });

    expect((screen.getByRole("button", { name: "Reset Cell Size" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("tab", { name: "second.csv" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset Cell Size" }));

    await waitFor(() => expect(applySessionEdit).toHaveBeenCalledExactlyOnceWith(2, { kind: "resetGridSizing" }, 0));
    expect(screen.getByTestId("grid").getAttribute("data-column-width")).toBe("");
    expect(screen.getByTestId("grid").getAttribute("data-row-height")).toBe("");
    expect((screen.getByRole("button", { name: "Reset Cell Size" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("tab", { name: "first.csv" }));
    expect(screen.getByTestId("grid").getAttribute("data-column-width")).toBe("240");
    expect(screen.getByTestId("grid").getAttribute("data-row-height")).toBe("60");
  });

  it("invalidates only the affected sizing axis after structural edits", async () => {
    const first = { ...summary(1, "first.csv"), gridSizing: { columnWidths: { 2: 240 }, rowHeights: { 7: 60 } } };
    vi.mocked(applySessionEdit)
      .mockResolvedValueOnce({ ...first, revision: 1, dirty: true, gridSizing: { columnWidths: { 2: 240 }, rowHeights: {} } })
      .mockResolvedValueOnce({ ...first, revision: 2, dirty: true, gridSizing: { columnWidths: {}, rowHeights: {} } });
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [first] });
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });
    fireEvent.click(screen.getByRole("button", { name: "Set grid state" }));

    fireEvent.click(screen.getByRole("button", { name: "Insert rows from grid" }));
    await waitFor(() => expect(applySessionEdit).toHaveBeenCalledWith(1, { kind: "insertRows", index: 0, count: 1 }, 0));
    expect(screen.getByTestId("grid").getAttribute("data-row-height")).toBe("");
    expect(screen.getByTestId("grid").getAttribute("data-column-width")).toBe("240");

    fireEvent.click(screen.getByRole("button", { name: "Insert columns from grid" }));
    await waitFor(() => expect(screen.getByTestId("grid").getAttribute("data-column-width")).toBe(""));
  });

  it("keeps custom row heights when a cell is edited in a sorted view", async () => {
    const first = { ...summary(1, "first.csv"), sortCount: 1, gridSizing: { columnWidths: {}, rowHeights: { 7: 60 } } };
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [first] });
    vi.mocked(applySessionEdit).mockResolvedValue({ ...first, revision: 1, dirty: true });
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });
    fireEvent.click(screen.getByRole("button", { name: "Set grid state" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit cell from grid" }));
    await waitFor(() => expect(applySessionEdit).toHaveBeenCalledWith(1, { kind: "setCells", cells: [{ row: 0, column: 0, value: "Edited" }] }, 0));
    expect(screen.getByTestId("grid").getAttribute("data-row-height")).toBe("60");
    expect(screen.getByTestId("grid").getAttribute("data-selection-row")).toBe("7");
  });

  it("waits for the active cell to save before removing sorting and filters", async () => {
    const first = { ...summary(1, "first.csv"), sortCount: 1, filtersActive: true };
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [first] });
    vi.mocked(setSessionView).mockResolvedValue({ ...first, sortCount: 0, filtersActive: false, viewRevision: 1 });
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });
    let finish!: () => void;
    vi.mocked(flushCellEdits).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Quitar filtros y ordenación" }));
    expect(setSessionView).not.toHaveBeenCalled();
    await act(async () => { finish(); });
    await waitFor(() => expect(setSessionView).toHaveBeenCalledWith(1, { sorts: [], filters: [] }));
    expect(applySessionEdit).not.toHaveBeenCalled();
  });

  it("shows the previous sizes on Undo and the group sizes on Redo", async () => {
    const first = { ...summary(1, "first.csv"), gridSizing: { columnWidths: { 2: 225, 3: 250 }, rowHeights: { 7: 60 } } };
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [first] });
    vi.mocked(undoSession).mockResolvedValue({ ...first, gridSizing: { columnWidths: { 2: 180, 3: 200 }, rowHeights: { 7: 60 } } });
    vi.mocked(redoSession).mockResolvedValue(first);
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByTestId("grid").getAttribute("data-column-width")).toBe("180"));
    expect(undoSession).toHaveBeenCalledExactlyOnceWith(1);
    expect(screen.getByTestId("grid").getAttribute("data-row-height")).toBe("60");
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    await waitFor(() => expect(screen.getByTestId("grid").getAttribute("data-column-width")).toBe("225"));
    expect(redoSession).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("propagates the complete tab order to the workspace", async () => {
    const first = summary(1, "first.csv");
    const second = summary(2, "second.csv");
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [first, second] });
    vi.mocked(reorderWorkspace).mockResolvedValue({ documents: [second, first] });
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });

    fireEvent.keyDown(screen.getByRole("tab", { name: "second.csv" }), {
      key: "ArrowLeft",
      altKey: true,
      shiftKey: true,
    });

    await waitFor(() => expect(reorderWorkspace).toHaveBeenCalledWith([2, 1]));
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["second.csv", "first.csv"]);
  });

  it("leaves sidebar Python shortcuts to the editor without undoing or closing the table", async () => {
    render(<><div className="sidebar-editor"><textarea aria-label="Sidebar Python" /></div><App /></>);
    await screen.findByRole("tab", { name: "first.csv" });
    const editor = screen.getByRole("textbox", { name: "Sidebar Python" });
    for (const key of ["z", "y", "f", "w", "t", "Tab"]) {
      fireEvent.keyDown(editor, { key, ctrlKey: true });
    }
    expect(undoSession).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
    expect(newSession).not.toHaveBeenCalled();
    expect(screen.getByTestId("grid").getAttribute("data-document-id")).toBe("1");
  });

  it("cycles tabs with Ctrl+Tab and creates with the platform shortcut", async () => {
    vi.mocked(getWorkspaceSummary).mockResolvedValue({
      documents: [summary(1, "first.csv"), summary(2, "second.csv")],
    });
    vi.mocked(newSession).mockResolvedValue(summary(3, "Untitled.csv", false, null));
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });

    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(screen.getByTestId("grid").getAttribute("data-document-id")).toBe("2");
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId("grid").getAttribute("data-document-id")).toBe("1");
    fireEvent.keyDown(window, { key: "t", metaKey: true });
    await waitFor(() => expect(newSession).toHaveBeenCalledOnce());
    expect(screen.getByTestId("grid").getAttribute("data-document-id")).toBe("3");
  });

  it("docks Python Macro, locks the document, and restores Explorer on close", async () => {
    vi.mocked(getWorkspaceSummary).mockResolvedValue({
      documents: [summary(1, "first.csv"), summary(2, "second.csv")],
    });
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });

    fireEvent.click(screen.getByRole("button", { name: "Explore Panel" }));
    expect(screen.getByRole("complementary", { name: "Data explorer" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Python Macro" }));
    expect(screen.queryByRole("complementary", { name: "Data explorer" })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Python Macro" })).toBeTruthy();
    expect(screen.getByTestId("grid").getAttribute("data-read-only")).toBe("true");
    expect((screen.getByRole("tab", { name: "second.csv" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Explore Panel" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Insert rows from grid" }));
    expect(applySessionEdit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Close Python Macro" }));
    expect(screen.queryByRole("complementary", { name: "Python Macro" })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Data explorer" })).toBeTruthy();
    expect(screen.getByTestId("grid").getAttribute("data-read-only")).toBe("false");
    expect((screen.getByRole("tab", { name: "second.csv" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("uses the custom dirty dialog and selects the right-hand neighbor after discard", async () => {
    const first = summary(1, "first.csv", true);
    const second = summary(2, "second.csv");
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [first, second] });
    vi.mocked(closeSession).mockResolvedValue({ documents: [second] });
    render(<App />);
    await screen.findByRole("tab", { name: /first.csv/ });

    fireEvent.click(screen.getByRole("button", { name: "Close first.csv" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(closeSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Close first.csv" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    await waitFor(() => expect(closeSession).toHaveBeenCalledWith(1, true));
    expect(screen.getByTestId("grid").getAttribute("data-document-id")).toBe("2");
  });

  it("closes the last clean tab without creating another document", async () => {
    vi.mocked(closeSession).mockResolvedValue({ documents: [] });
    render(<App />);
    await screen.findByRole("tab", { name: "first.csv" });

    fireEvent.click(screen.getByRole("button", { name: "Close first.csv" }));

    await waitFor(() => expect(closeSession).toHaveBeenCalledWith(1, false));
    expect(newSession).not.toHaveBeenCalled();
    expect(screen.queryByTestId("grid")).toBeNull();
  });

  it("offers one application-close dialog for every dirty document", async () => {
    vi.mocked(getWorkspaceSummary).mockResolvedValue({
      documents: [summary(1, "first.csv", true), summary(2, "second.csv", true)],
    });
    render(<App />);
    await screen.findByRole("tab", { name: /first.csv/ });

    await act(async () => {
      await nativeWindow.closeHandler?.({ preventDefault: vi.fn() });
    });

    expect(screen.getByRole("button", { name: "Save all" })).toBeTruthy();
    expect(screen.getByRole("dialog").querySelectorAll("li")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Discard all" }));
    await waitFor(() => expect(discardRecovery).toHaveBeenCalledOnce());
    expect(exitApplication).toHaveBeenCalledOnce();
  });

  it("stops Save All when a pathless document save is cancelled", async () => {
    const first = summary(1, "first.csv", true);
    const second = summary(2, "Untitled.csv", true, null);
    vi.mocked(getWorkspaceSummary).mockResolvedValue({ documents: [first, second] });
    vi.mocked(saveSession).mockResolvedValue({ ...first, dirty: false });
    vi.mocked(save).mockResolvedValue(null);
    render(<App />);
    await screen.findByRole("tab", { name: /first.csv/ });
    await act(async () => {
      await nativeWindow.closeHandler?.({ preventDefault: vi.fn() });
    });

    fireEvent.click(screen.getByRole("button", { name: "Save all" }));

    await waitFor(() => expect(saveSession).toHaveBeenCalledWith(1, "/tmp/first.csv"));
    expect(save).toHaveBeenCalledOnce();
    expect(exitApplication).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});
