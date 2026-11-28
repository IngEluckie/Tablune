// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RibbonHeader from "./RibbonHeader";

const defaultProps = {
  documentName: "Untitled.csv",
  dirty: false,
  busy: false,
  error: null,
  delimiter: ",",
  headerEnabled: false,
  canUndo: false,
  canRedo: false,
  canChangeRows: true,
  canDuplicate: false,
  hasView: false,
  hasCustomSizing: false,
  theme: "light" as const,
  onNew: vi.fn(),
  onOpen: vi.fn(),
  onSave: vi.fn(),
  onSaveAs: vi.fn(),
  onDuplicate: vi.fn(),
  onExportView: vi.fn(),
  onUndo: vi.fn(),
  onRedo: vi.fn(),
  onCut: vi.fn(),
  onCopy: vi.fn(),
  onPaste: vi.fn(),
  onInsertRow: vi.fn(),
  onDeleteRow: vi.fn(),
  onInsertColumn: vi.fn(),
  onDeleteColumn: vi.fn(),
  onFind: vi.fn(),
  onHeaderChange: vi.fn(),
  onToggleExplorer: vi.fn(),
  onClearView: vi.fn(),
  onResetCellSizing: vi.fn(),
  onPythonMacro: vi.fn(),
  onThemeChange: vi.fn(),
  onDelimiterChange: vi.fn(),
  onDocumentNameCommit: vi.fn().mockResolvedValue(true),
};

describe("RibbonHeader", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps navigation and theme available without a table", () => {
    const onThemeChange = vi.fn();
    render(<RibbonHeader tableAvailable={false} theme="light" onThemeChange={onThemeChange}
      navigation={<button>Home</button>} fileActions={<button>Save project</button>} />);
    expect(screen.getByRole("button", { name: "Home" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    expect(screen.getAllByRole("button", { name: /Save/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Dark mode" }));
    expect(onThemeChange).toHaveBeenCalledWith("dark");
    expect(screen.queryByRole("button", { name: "Reset Cell Size" })).toBeNull();
  });

  it("shows the official Tablune Sheets icon and wordmark", () => {
    const { container } = render(<RibbonHeader {...defaultProps} />);

    const brand = screen.getByRole("img", { name: "Tablune Sheets" });
    expect(brand.querySelector(".compact-brand-icon")?.getAttribute("src")).toBe("/brand/tablune-icon.png");
    expect(brand.querySelector(".compact-brand-wordmark")?.getAttribute("src")).toBe("/brand/tablune-wordmark.png");
    expect(container.querySelector(".compact-brand-mark")).toBeNull();
    expect(container.querySelector(".compact-brand-name")).toBeNull();
  });

  it("exposes project formula tools and calculation state only when supported", () => {
    const formulas = { running: false, status: "Resultados al día", autoSumAvailable: true, onAutoSum: vi.fn(), onInsert: vi.fn(), onProject: vi.fn(), onRecalculate: vi.fn(), onCancel: vi.fn() };
    const { rerender } = render(<RibbonHeader {...defaultProps} />);
    expect(screen.queryByRole("button", { name: "Fórmulas" })).toBeNull();
    rerender(<RibbonHeader {...defaultProps} formulas={formulas} />);
    fireEvent.click(screen.getByRole("button", { name: "Fórmulas" }));
    fireEvent.click(screen.getByRole("button", { name: "Σ Autosuma" }));
    fireEvent.click(screen.getByRole("button", { name: "ƒx Insertar función" }));
    fireEvent.click(screen.getByRole("button", { name: "Funciones del proyecto" }));
    expect(screen.queryByRole("button", { name: "Activar Python" })).toBeNull();
    for (const action of [formulas.onAutoSum, formulas.onInsert, formulas.onProject]) expect(action).toHaveBeenCalledOnce();
    expect(formulas.onRecalculate).not.toHaveBeenCalled();
    rerender(<RibbonHeader {...defaultProps} formulas={{ ...formulas, autoSumAvailable: false, status: "Al día" }} />);
    expect(screen.getByRole("button", { name: "Σ Autosuma" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Recalcular todo" }));
    expect(formulas.onRecalculate).toHaveBeenCalledOnce();
    rerender(<RibbonHeader {...defaultProps} formulas={{ ...formulas, running: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancelar cálculo" }));
    expect(formulas.onCancel).toHaveBeenCalledOnce();
  });

  it("opens by clicking a menu and closes after leaving the top region", () => {
    vi.useFakeTimers();
    render(<RibbonHeader {...defaultProps} />);

    const region = screen.getByTestId("top-region");
    expect(region.classList.contains("ribbon-open")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "File" }));
    expect(region.classList.contains("ribbon-open")).toBe(true);

    fireEvent.mouseLeave(region);
    act(() => vi.advanceTimersByTime(179));
    expect(region.classList.contains("ribbon-open")).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(region.classList.contains("ribbon-open")).toBe(false);
  });

  it("does not open or switch panels when hovering menus, the document, or the brand", () => {
    render(<RibbonHeader {...defaultProps} />);

    const region = screen.getByTestId("top-region");
    fireEvent.mouseEnter(screen.getByTitle("Untitled.csv"));
    fireEvent.mouseEnter(screen.getByRole("img", { name: "Tablune Sheets" }));
    fireEvent.mouseEnter(screen.getByRole("button", { name: "Edit" }));
    fireEvent.mouseEnter(screen.getByRole("button", { name: "Data" }));
    expect(region.classList.contains("ribbon-open")).toBe(false);
    expect(screen.queryByRole("button", { name: "New" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    for (const name of ["File", "Edit", "Data"]) fireEvent.mouseEnter(screen.getByRole("button", { name }));
    expect(screen.getByRole("region", { name: "View options" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "View" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("region", { name: "Data options" })).toBeNull();
  });

  it("keeps a pinned panel unchanged on hover and focus until a menu is activated", () => {
    window.localStorage.setItem("tablune.ribbonPinned", "true");
    render(<RibbonHeader {...defaultProps} />);
    fireEvent.click(screen.getByRole("button", { name: "Data" }));
    const edit = screen.getByRole("button", { name: "Edit" });
    fireEvent.mouseEnter(edit);
    fireEvent.focus(edit);
    expect(screen.getByRole("region", { name: "Data options" })).toBeTruthy();
    // Native buttons dispatch click for Enter/Space, as well as pointer activation.
    fireEvent.click(edit, { detail: 0 });
    expect(screen.getByRole("region", { name: "Edit options" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Pin" })).toHaveProperty("checked", true);
  });

  it("restores and updates the persistent pin preference", () => {
    window.localStorage.setItem("tablune.ribbonPinned", "true");
    render(<RibbonHeader {...defaultProps} />);

    const region = screen.getByTestId("top-region");
    const pin = screen.getByRole("checkbox", { name: "Pin" });
    expect((pin as HTMLInputElement).checked).toBe(true);
    expect(region.classList.contains("ribbon-open")).toBe(true);

    fireEvent.click(pin);
    expect((pin as HTMLInputElement).checked).toBe(false);
    expect(window.localStorage.getItem("tablune.ribbonPinned")).toBe("false");
  });

  it("switches contextual content and exposes implemented commands", () => {
    render(<RibbonHeader {...defaultProps} />);

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Paste" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Data" }));
    expect((screen.getByRole("button", { name: "Insert Row" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Python Macro" }));
    expect(defaultProps.onPythonMacro).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByRole("combobox", { name: "Delimiter" }), {
      target: { value: ";" },
    });
    expect(defaultProps.onDelimiterChange).toHaveBeenCalledWith(";");

    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect((screen.getByRole("button", { name: "Reset Cell Size" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("names the view reset clearly and keeps it independent from data edits", () => {
    const onClearView = vi.fn();
    render(<RibbonHeader {...defaultProps} hasView onClearView={onClearView} />);
    fireEvent.click(screen.getByRole("button", { name: "Data" }));
    const reset = screen.getByRole("button", { name: "Quitar filtros y ordenación" });
    expect(reset.title).toContain("No borra datos");
    expect(screen.queryByRole("button", { name: "Clear View" })).toBeNull();
    fireEvent.click(reset);
    expect(onClearView).toHaveBeenCalledOnce();
    expect(defaultProps.onDeleteRow).not.toHaveBeenCalled();
  });

  it("enables and runs the cell-size reset when custom sizing exists", () => {
    render(<RibbonHeader {...defaultProps} hasCustomSizing />);
    fireEvent.click(screen.getByRole("button", { name: "View" }));

    const reset = screen.getByRole("button", { name: "Reset Cell Size" }) as HTMLButtonElement;
    expect(reset.disabled).toBe(false);
    fireEvent.click(reset);

    expect(defaultProps.onResetCellSizing).toHaveBeenCalledOnce();
  });

  it("reflects and changes the dark mode preference", () => {
    const { rerender } = render(<RibbonHeader {...defaultProps} />);
    fireEvent.click(screen.getByRole("button", { name: "View" }));

    const darkMode = screen.getByRole("checkbox", { name: "Dark mode" });
    expect((darkMode as HTMLInputElement).checked).toBe(false);
    fireEvent.click(darkMode);
    expect(defaultProps.onThemeChange).toHaveBeenCalledWith("dark");

    rerender(<RibbonHeader {...defaultProps} theme="dark" />);
    expect((screen.getByRole("checkbox", { name: "Dark mode" }) as HTMLInputElement).checked).toBe(true);
  });

  it("preserves the working file actions", () => {
    render(<RibbonHeader {...defaultProps} />);
    fireEvent.click(screen.getByRole("button", { name: "File" }));

    fireEvent.click(screen.getByRole("button", { name: "New" }));
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.click(screen.getByRole("button", { name: "Save As" }));

    expect(defaultProps.onNew).toHaveBeenCalledOnce();
    expect(defaultProps.onOpen).toHaveBeenCalledOnce();
    expect(defaultProps.onSave).toHaveBeenCalledOnce();
    expect(defaultProps.onSaveAs).toHaveBeenCalledOnce();
  });

  it("enables duplicate only for a saved document", () => {
    const { rerender } = render(<RibbonHeader {...defaultProps} />);
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    expect((screen.getByRole("button", { name: "Duplicar" }) as HTMLButtonElement).disabled).toBe(true);

    rerender(<RibbonHeader {...defaultProps} canDuplicate />);
    const duplicate = screen.getByRole("button", { name: "Duplicar" }) as HTMLButtonElement;
    expect(duplicate.disabled).toBe(false);
    fireEvent.click(duplicate);
    expect(defaultProps.onDuplicate).toHaveBeenCalledOnce();
  });

  it("locks document mutations while keeping navigation tools available", () => {
    render(<RibbonHeader {...defaultProps} mutationsLocked canUndo canRedo hasView hasCustomSizing />);

    fireEvent.click(screen.getByRole("button", { name: "File" }));
    expect((screen.getByRole("button", { name: "New" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect((screen.getByRole("button", { name: "Cut" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Paste" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Copy" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Find" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Data" }));
    expect((screen.getByRole("combobox", { name: "Delimiter" }) as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Insert Row" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Explore" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect((screen.getByRole("checkbox", { name: "First row is header" }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Dark mode" }) as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Reset Cell Size" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("edits the document name on double click and commits it with Enter", async () => {
    render(<RibbonHeader {...defaultProps} />);

    fireEvent.doubleClick(screen.getByRole("button", { name: "Rename Untitled.csv" }));
    const input = screen.getByRole("textbox", { name: "Document name" });
    fireEvent.change(input, { target: { value: "renamed.csv" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(defaultProps.onDocumentNameCommit).toHaveBeenCalledWith("renamed.csv");
    });
    expect(screen.queryByRole("textbox", { name: "Document name" })).toBeNull();
  });

  it("cancels document name editing with Escape", () => {
    render(<RibbonHeader {...defaultProps} />);

    fireEvent.doubleClick(screen.getByRole("button", { name: "Rename Untitled.csv" }));
    const input = screen.getByRole("textbox", { name: "Document name" });
    fireEvent.change(input, { target: { value: "discarded.csv" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(defaultProps.onDocumentNameCommit).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "Document name" })).toBeNull();
    expect(screen.getByRole("button", { name: "Rename Untitled.csv" })).toBeTruthy();
  });
});

it("provides sheet zoom controls in View", () => {
  const onZoomChange = vi.fn();
  const { rerender } = render(<RibbonHeader {...defaultProps} zoom={1} onZoomChange={onZoomChange} />);
  fireEvent.click(screen.getByRole("button", { name: "View" }));
  fireEvent.change(screen.getByLabelText("Sheet zoom level"), { target: { value: "150" } });
  expect(onZoomChange).toHaveBeenLastCalledWith(1.5);
  rerender(<RibbonHeader {...defaultProps} zoom={1.5} onZoomChange={onZoomChange} />);
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  expect(onZoomChange).toHaveBeenLastCalledWith(1.6);
  fireEvent.click(screen.getByRole("button", { name: "Reset Zoom" }));
  expect(onZoomChange).toHaveBeenLastCalledWith(1);
  cleanup();
});
