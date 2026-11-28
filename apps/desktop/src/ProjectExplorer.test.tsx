// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ProjectExplorer from "./ProjectExplorer";
import type { ComponentProps } from "react";
import type { ProjectSummary } from "./types";

const fixture = (): ProjectSummary => ({
  projectId: 1, persistentId: "p-1", name: "GenesysMI", path: null, dirty: false, revision: "0",
  tables: [{ id: "t1", document: { documentId: 10, displayName: "Table" } as ProjectSummary["tables"][number]["document"] }],
  markdown: [{ id: "d1", name: "Notas.md", content: "", revision: 0, path: null, dirty: false, images: {} }],
  scripts: [{ id: "s1", name: "Clean.py", code: "", revision: 0, inputTableId: "t1" }],
  organization: { folders: [{ id: "data", name: "Datos", parentId: null }, { id: "source", name: "Origen", parentId: "data" }, { id: "analysis", name: "Análisis", parentId: null }], itemFolders: { t1: "source", d1: "data", s1: "analysis" } },
});
beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function mount(overrides: Partial<ComponentProps<typeof ProjectExplorer>> = {}) {
  const project = fixture();
  const props = { project, active: { kind: "table" as const, id: "t1" }, disabled: false, onAction: vi.fn().mockResolvedValue(project), onOpen: vi.fn(), onCreate: vi.fn(), onImport: vi.fn(), onRename: vi.fn(), onCommitRename: vi.fn().mockResolvedValue(undefined), onDelete: vi.fn(), onExport: vi.fn(), onDuplicate: vi.fn(), onFunctions: vi.fn(), ...overrides };
  return { ...render(<ProjectExplorer {...props} />), props };
}
function newMenu() { fireEvent.click(screen.getByRole("button", { name: "Nuevo elemento" })); }
function options(name: string) { fireEvent.click(screen.getByRole("button", { name: `Opciones de ${name}` })); }
function transfer() {
  const values = new Map<string, string>();
  return { types: ["application/x-tablune-project-item"], setData: (type: string, value: string) => values.set(type, value), getData: (type: string) => values.get(type) ?? "", effectAllowed: "", dropEffect: "" };
}
function dragAt(target: Element, type: "dragover" | "drop", dataTransfer: ReturnType<typeof transfer>, clientY: number) {
  fireEvent(target, Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer, clientY }));
}
function row(name: string) {
  const element = screen.getByRole("treeitem", { name }).parentElement!;
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({ top: 100, bottom: 140, height: 40, left: 0, right: 260, width: 260, x: 0, y: 100, toJSON: () => ({}) });
  return element;
}
function flatProject() {
  const project = fixture();
  project.organization = { folders: [], itemFolders: {} };
  project.tables[0].document.displayName = "Ventas.csv";
  return project;
}
const visibleIds = () => screen.getAllByRole("treeitem").map(e => e.getAttribute("data-entry-id"));
function slowClickName(name: string) {
  const label = screen.getByRole("treeitem", { name }).querySelector(".project-tree-name")!;
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  fireEvent.click(label, { detail: 1 });
  now.mockReturnValue(1600);
  fireEvent.click(label, { detail: 1 });
  now.mockRestore();
}

it("reveals active ancestors, opens mixed item types, and retains the tree when returning from a script", () => {
  const { props, rerender } = mount();
  expect(screen.getByRole("treeitem", { name: "Tabla Table" })).toBeTruthy();
  expect(screen.getByRole("treeitem", { name: "Documento Notas.md" })).toBeTruthy();
  fireEvent.click(screen.getByRole("treeitem", { name: "Carpeta Análisis" }));
  fireEvent.click(screen.getByRole("treeitem", { name: "Script Clean.py" }));
  expect(props.onOpen).toHaveBeenCalledWith({ kind: "script", id: "s1" });
  rerender(<ProjectExplorer {...props} editor={{ kind: "script", id: "s1" }} />);
  rerender(<ProjectExplorer {...props} editor={null} />);
  expect(screen.getByRole("treeitem", { name: "Script Clean.py" }).getAttribute("aria-selected")).toBe("true");
});
it("creates a folder in the selected folder and reveals it after success", async () => {
  const project = fixture();
  project.organization!.folders.push({ id: "new", name: "Mes", parentId: "data" });
  const onAction = vi.fn().mockResolvedValue(project);
  mount({ onAction });
  fireEvent.click(screen.getByRole("treeitem", { name: "Carpeta Datos" }));
  newMenu();fireEvent.click(screen.getByRole("menuitem", { name: "Nueva carpeta" }));
  const input = screen.getByRole("textbox", { name: "Nombre de carpeta" });
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "Mes" } });
  fireEvent.submit(screen.getByRole("form", { name: "Nueva carpeta" }));
  await waitFor(() => expect(onAction).toHaveBeenCalledWith({ kind: "createFolder", name: "Mes", parentId: "data" }));
  await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
});
it("creates and imports in the selected file's parent and allows choosing the project root", () => {
  const { props } = mount();
  newMenu();fireEvent.click(screen.getByRole("menuitem", { name: "Nuevo script" }));
  expect(props.onCreate).toHaveBeenCalledWith("script", "source");
  newMenu();fireEvent.click(screen.getByRole("menuitem", { name: "Importar Markdown…" }));
  expect(props.onImport).toHaveBeenCalledWith("markdown", "source");
  fireEvent.click(screen.getByRole("button", { name: "Raíz de GenesysMI" }));
  newMenu();fireEvent.click(screen.getByRole("menuitem", { name: "Nueva tabla" }));
  expect(props.onCreate).toHaveBeenCalledWith("table", null);
});
it("offers valid move destinations and dispatches a stable item ID", async () => {
  const { props } = mount();
  options("Datos");fireEvent.click(screen.getByRole("menuitem", { name: "Mover a…" }));
  const select = screen.getByRole("combobox", { name: "Carpeta de destino" });
  expect(within(select).queryByRole("option", { name: "Datos" })).toBeNull();
  expect(within(select).queryByRole("option", { name: /Origen/ })).toBeNull();
  fireEvent.change(select, { target: { value: "analysis" } });
  fireEvent.click(screen.getByRole("button", { name: "Mover" }));
  await waitFor(() => expect(props.onAction).toHaveBeenCalledWith({ kind: "moveItem", itemId: "data", folderId: "analysis" }));
});
it("renames folders, reports backend validation errors, and keeps the entered name for correction", async () => {
  const onAction = vi.fn().mockRejectedValue(new Error("Ya existe una carpeta con ese nombre"));
  mount({ onAction });
  options("Datos");fireEvent.click(screen.getByRole("menuitem", { name: "Renombrar" }));
  fireEvent.change(screen.getByLabelText("Nombre de carpeta"), { target: { value: "Análisis" } });
  fireEvent.submit(screen.getByRole("form", { name: "Renombrar carpeta" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Error: Ya existe una carpeta con ese nombre");
  expect(screen.getByLabelText("Nombre de carpeta")).toHaveProperty("value", "Análisis");
  expect(onAction).toHaveBeenCalledWith({ kind: "renameFolder", folderId: "data", name: "Análisis" });
});
it("removes the folder through the content-preserving action", async () => {
  const { props } = mount();
  options("Datos");fireEvent.click(screen.getByRole("menuitem", { name: "Quitar carpeta y conservar contenido" }));
  await waitFor(() => expect(props.onAction).toHaveBeenCalledWith({ kind: "removeFolder", folderId: "data" }));
  expect(props.onDelete).not.toHaveBeenCalled();
});
it("exports and duplicates the chosen item instead of acting on the currently open table", () => {
  const { props } = mount();
  options("Notas.md");fireEvent.click(screen.getByRole("menuitem", { name: "Exportar Markdown…" }));
  expect(props.onExport).toHaveBeenCalledWith({ kind: "markdown", id: "d1" });
  options("Table");fireEvent.click(screen.getByRole("menuitem", { name: "Duplicar tabla" }));
  expect(props.onDuplicate).toHaveBeenCalledWith("t1");
});
it("moves a dragged item and ignores drags from other projects", async () => {
  const { props } = mount();
  const values = new Map<string, string>();
  const transfer = { types: ["application/x-tablune-project-item"], setData: (type: string, value: string) => values.set(type, value), getData: (type: string) => values.get(type) ?? "", effectAllowed: "", dropEffect: "" };
  const source = screen.getByRole("treeitem", { name: "Tabla Table" });
  const target = screen.getByRole("treeitem", { name: "Carpeta Análisis" }).parentElement!;
  fireEvent.dragStart(source, { dataTransfer: transfer });
  fireEvent.dragOver(target, { dataTransfer: transfer });
  fireEvent.drop(target, { dataTransfer: transfer });
  await waitFor(() => expect(props.onAction).toHaveBeenCalledWith({ kind: "moveItem", itemId: "t1", folderId: "analysis" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Nuevo elemento" })).toHaveProperty("disabled", false));
  vi.mocked(props.onAction).mockClear();
  fireEvent.dragStart(source, { dataTransfer: transfer });
  values.set(transfer.types[0], JSON.stringify({ projectId: 99, id: "t1" }));
  fireEvent.drop(target, { dataTransfer: transfer });
  expect(props.onAction).not.toHaveBeenCalled();
});
it("restores collapsed folders across remounts instead of reopening the active path", () => {
  const view = mount();
  fireEvent.click(screen.getByRole("button", { name: "Contraer todas las carpetas" }));
  expect(screen.queryByRole("treeitem", { name: "Tabla Table" })).toBeNull();
  view.unmount();mount();
  expect(screen.getByRole("treeitem", { name: "Carpeta Datos" }).getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("treeitem", { name: "Tabla Table" })).toBeNull();
});
it("supports tree keyboard navigation and locks mutations without blocking navigation", () => {
  const { props } = mount({ disabled: true });
  const folder = screen.getByRole("treeitem", { name: "Carpeta Análisis" });
  folder.focus();fireEvent.keyDown(folder, { key: "ArrowDown" });
  expect(document.activeElement).toBe(screen.getByRole("treeitem", { name: "Carpeta Datos" }));
  fireEvent.keyDown(document.activeElement!, { key: "F2" });
  expect(screen.queryByRole("form")).toBeNull();
  expect(screen.getByRole("button", { name: "Nuevo elemento" })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("treeitem", { name: "Tabla Table" }));
  expect(props.onOpen).toHaveBeenCalledWith({ kind: "table", id: "t1" });
});
it("displays abbreviated names while opening, renaming, and exporting the actual files by ID", () => {
  const project = flatProject();
  const { props } = mount({ project });
  const table = screen.getByRole("treeitem", { name: "Tabla Ventas.csv" });
  const document = screen.getByRole("treeitem", { name: "Documento Notas.md" });
  expect(table.querySelector(".project-tree-name")?.textContent).toBe("Ventas");
  expect(document.querySelector(".project-tree-name")?.textContent).toBe("Notas");
  expect(table.title).toBe("Ventas.csv");
  expect(document.title).toBe("Notas.md");
  fireEvent.click(table);fireEvent.click(document);
  expect(vi.mocked(props.onOpen).mock.calls).toEqual([[{ kind: "table", id: "t1" }], [{ kind: "markdown", id: "d1" }]]);
  options("Ventas.csv");fireEvent.click(screen.getByRole("menuitem", { name: "Renombrar" }));
  expect(props.onRename).toHaveBeenCalledWith({ kind: "table", id: "t1" });
  options("Notas.md");fireEvent.click(screen.getByRole("menuitem", { name: "Exportar Markdown…" }));
  expect(props.onExport).toHaveBeenCalledWith({ kind: "markdown", id: "d1" });
  expect(project.tables[0].document.displayName).toBe("Ventas.csv");
  expect(project.markdown![0].name).toBe("Notas.md");
});
it("distinguishes CSV and Markdown files with the same abbreviated name", () => {
  const project = flatProject();
  project.tables[0].document.displayName = "Notas.csv";
  const { props } = mount({ project });
  const table = screen.getByRole("treeitem", { name: "Tabla Notas.csv" });
  const document = screen.getByRole("treeitem", { name: "Documento Notas.md" });
  expect(table.querySelector(".project-tree-name")?.textContent).toBe("Notas");
  expect(document.querySelector(".project-tree-name")?.textContent).toBe("Notas");
  fireEvent.click(table);fireEvent.click(document);
  expect(vi.mocked(props.onOpen).mock.calls).toEqual([[{ kind: "table", id: "t1" }], [{ kind: "markdown", id: "d1" }]]);
});
it("shows an insertion line, reorders both directions, and restores the order after reopening with a new runtime ID", () => {
  const view = mount({ project: flatProject() });
  const data = transfer();
  expect(visibleIds()).toEqual(["s1", "d1", "t1"]);
  fireEvent.dragStart(screen.getByRole("treeitem", { name: "Tabla Ventas.csv" }), { dataTransfer: data });
  const first = row("Script Clean.py");
  dragAt(first, "dragover", data, 101);
  expect(first.querySelector(".project-tree-insertion.before")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("Soltar antes de Clean.py");
  dragAt(first, "drop", data, 101);
  expect(visibleIds()).toEqual(["t1", "s1", "d1"]);
  expect(view.props.onAction).not.toHaveBeenCalled();
  const last = row("Documento Notas.md");
  fireEvent.dragStart(screen.getByRole("treeitem", { name: "Script Clean.py" }), { dataTransfer: data });
  dragAt(last, "dragover", data, 139);
  expect(last.querySelector(".project-tree-insertion.after")).toBeTruthy();
  dragAt(last, "drop", data, 139);
  expect(visibleIds()).toEqual(["t1", "d1", "s1"]);
  expect(screen.getByRole("tree").querySelector(".project-tree-insertion")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("");
  view.unmount();
  const project = flatProject(); project.projectId = 99;
  const reopened = mount({ project });
  expect(visibleIds()).toEqual(["t1", "d1", "s1"]);
  project.tables[0].document.displayName = "AAA.CSV";
  reopened.rerender(<ProjectExplorer {...reopened.props} project={{ ...project }} />);
  expect(visibleIds()).toEqual(["t1", "d1", "s1"]);
  expect(screen.getByRole("treeitem", { name: "Tabla AAA.CSV" }).querySelector(".project-tree-name")?.textContent).toBe("AAA");
  reopened.unmount();
  mount({ project: { ...flatProject(), persistentId: "another-project" } });
  expect(visibleIds()).toEqual(["s1", "d1", "t1"]);
});
it("inserts a file beside a file in another folder only after the move succeeds", async () => {
  const project = fixture();
  const moved = structuredClone(project);
  moved.organization!.itemFolders.t1 = "data";
  const view = mount({ project, onAction: vi.fn().mockResolvedValue(moved) });
  const data = transfer();
  fireEvent.dragStart(screen.getByRole("treeitem", { name: "Tabla Table" }), { dataTransfer: data });
  const target = row("Documento Notas.md");
  dragAt(target, "dragover", data, 139);
  dragAt(target, "drop", data, 139);
  await waitFor(() => expect(view.props.onAction).toHaveBeenCalledWith({ kind: "moveItem", itemId: "t1", folderId: "data" }));
  await waitFor(() => expect(JSON.parse(localStorage.getItem("tablune.explorer.p-1")!).order.data).toEqual(["source", "d1", "t1"]));
  view.rerender(<ProjectExplorer {...view.props} project={moved} />);
  expect(visibleIds()).toEqual(["analysis", "data", "source", "d1", "t1"]);
  expect(screen.getByRole("treeitem", { name: "Tabla Table" }).title).toBe("Datos / Table");
});
it("appends a root sibling at the end when dropped in the empty tree space", () => {
  const { props } = mount({ project: flatProject() });
  const data = transfer();
  fireEvent.dragStart(screen.getByRole("treeitem", { name: "Script Clean.py" }), { dataTransfer: data });
  const tree = screen.getByRole("tree");
  fireEvent.dragOver(tree, { dataTransfer: data });
  expect(screen.getByRole("button", { name: "Raíz de GenesysMI" }).classList.contains("drop-target")).toBe(true);
  expect(screen.getByRole("status").textContent).toBe("Soltar al final de GenesysMI");
  fireEvent.drop(tree, { dataTransfer: data });
  expect(visibleIds()).toEqual(["d1", "t1", "s1"]);
  expect(props.onAction).not.toHaveBeenCalled();
});
it("keeps order and selection unchanged when a folder move fails", async () => {
  const view = mount({ onAction: vi.fn().mockRejectedValue(new Error("No se pudo mover")) });
  const before = localStorage.getItem("tablune.explorer.p-1");
  const data = transfer();
  fireEvent.dragStart(screen.getByRole("treeitem", { name: "Tabla Table" }), { dataTransfer: data });
  const target = row("Carpeta Análisis");
  dragAt(target, "dragover", data, 120);
  expect(target.classList.contains("drop-target")).toBe(true);
  dragAt(target, "drop", data, 120);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Error: No se pudo mover");
  expect(localStorage.getItem("tablune.explorer.p-1")).toBe(before);
  expect(screen.getByRole("treeitem", { name: "Tabla Table" }).getAttribute("aria-selected")).toBe("true");
  expect(view.props.onAction).toHaveBeenCalledTimes(1);
});
it("places an after-folder indicator beneath its expanded subtree and clears it on cancellation", () => {
  mount();
  fireEvent.click(screen.getByRole("treeitem", { name: "Carpeta Análisis" }));
  const data = transfer();
  const source = screen.getByRole("treeitem", { name: "Script Clean.py" });
  fireEvent.dragStart(source, { dataTransfer: data });
  const target = row("Carpeta Datos");
  dragAt(target, "dragover", data, 139);
  const indicator = screen.getByRole("tree").querySelector(".project-tree-insertion.after")!;
  expect(indicator.parentElement).toBe(screen.getByRole("treeitem", { name: "Documento Notas.md" }).parentElement);
  expect((indicator as HTMLElement).style.left).toBe("0px");
  fireEvent.dragEnd(source, { dataTransfer: data });
  expect(screen.getByRole("tree").querySelector(".project-tree-insertion")).toBeNull();
  expect(JSON.parse(localStorage.getItem("tablune.explorer.p-1")!).order).toEqual({});
});
it("rejects folder cycles, external drops, and disabled drags without changing the order", () => {
  const view = mount();
  const data = transfer();
  const source = screen.getByRole("treeitem", { name: "Carpeta Datos" });
  fireEvent.dragStart(source, { dataTransfer: data });
  const child = row("Carpeta Origen");
  dragAt(child, "dragover", data, 120);
  expect(data.dropEffect).toBe("none");
  dragAt(child, "drop", data, 120);
  expect(view.props.onAction).not.toHaveBeenCalled();
  dragAt(row("Carpeta Análisis"), "drop", transfer(), 120);
  view.rerender(<ProjectExplorer {...view.props} disabled />);
  expect(fireEvent.dragStart(source, { dataTransfer: data })).toBe(false);
  expect(source.draggable).toBe(false);
  expect(JSON.parse(localStorage.getItem("tablune.explorer.p-1")!).order).toEqual({});
});
it("renames on two separate name clicks, saves once on Enter, and keeps file identity and order", async () => {
  const view = mount({ project: flatProject() });
  const before = visibleIds();
  slowClickName("Documento Notas.md");
  const input = screen.getByRole("textbox", { name: "Renombrar Notas" }) as HTMLInputElement;
  expect(input.value).toBe("Notas");
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
  expect(view.props.onOpen).toHaveBeenCalledTimes(1);
  fireEvent.change(input, { target: { value: "Resumen" } });
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.blur(input);
  await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
  expect(view.props.onCommitRename).toHaveBeenCalledExactlyOnceWith({ kind: "markdown", id: "d1" }, "Resumen.md");
  expect(view.props.onRename).not.toHaveBeenCalled();
  expect(visibleIds()).toEqual(before);
  expect(document.activeElement).toBe(screen.getByRole("treeitem", { name: "Documento Notas.md" }));
});
it("cancels inline renaming on Escape and saves a CSV base name on blur", async () => {
  const { props } = mount({ project: flatProject() });
  slowClickName("Tabla Ventas.csv");
  let input = screen.getByRole("textbox", { name: "Renombrar Ventas" }) as HTMLInputElement;
  expect(input.value).toBe("Ventas");
  fireEvent.change(input, { target: { value: "Cancelado" } });
  fireEvent.keyDown(input, { key: "Escape" });
  fireEvent.blur(input);
  expect(props.onCommitRename).not.toHaveBeenCalled();
  expect(screen.queryByRole("textbox")).toBeNull();
  slowClickName("Tabla Ventas.csv");
  input = screen.getByRole("textbox", { name: "Renombrar Ventas" }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "Presupuesto.csv" } });
  const next = screen.getByRole("treeitem", { name: "Documento Notas.md" });
  next.focus();
  await waitFor(() => expect(props.onCommitRename).toHaveBeenCalledExactlyOnceWith({ kind: "table", id: "t1" }, "Presupuesto.csv"));
  await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
  expect(document.activeElement).toBe(next);
});
it("keeps invalid or rejected names editable for correction", async () => {
  const { props } = mount({ onCommitRename: vi.fn().mockRejectedValue(new Error("Ya existe")) });
  slowClickName("Documento Notas.md");
  const input = screen.getByRole("textbox", { name: "Renombrar Notas" }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "  " } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByRole("alert").textContent).toContain("Escribe un nombre");
  expect(props.onCommitRename).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "Resumen" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Error: Ya existe");
  await waitFor(() => expect(input.disabled).toBe(false));
  expect(input.value).toBe("Resumen");
  expect(document.activeElement).toBe(input);
});
it("uses the folder action for inline folder renaming", async () => {
  const { props } = mount();
  slowClickName("Carpeta Datos");
  const input = screen.getByRole("textbox", { name: "Renombrar Datos" });
  fireEvent.change(input, { target: { value: "Datos nuevos" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
  expect(props.onAction).toHaveBeenCalledWith({ kind: "renameFolder", folderId: "data", name: "Datos nuevos" });
  expect(props.onCommitRename).not.toHaveBeenCalled();
});
it("does not rename on a fast double-click, keyboard activation, or a click after dragging", () => {
  const view = mount({ project: flatProject() });
  const item = screen.getByRole("treeitem", { name: "Tabla Ventas.csv" });
  const label = item.querySelector(".project-tree-name")!;
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  fireEvent.click(label, { detail: 1 });
  now.mockReturnValue(1100);fireEvent.click(label, { detail: 2 });
  expect(screen.queryByRole("textbox")).toBeNull();
  now.mockReturnValue(1800);fireEvent.click(label, { detail: 1 });
  expect(screen.queryByRole("textbox")).toBeNull();
  const data = transfer();
  fireEvent.dragStart(item, { dataTransfer: data });fireEvent.dragEnd(item, { dataTransfer: data });
  now.mockReturnValue(2500);fireEvent.click(label, { detail: 1 });
  expect(screen.queryByRole("textbox")).toBeNull();
  now.mockReturnValue(3200);fireEvent.click(item, { detail: 0 });
  expect(screen.queryByRole("textbox")).toBeNull();
  view.rerender(<ProjectExplorer {...view.props} disabled />);
  slowClickName("Tabla Ventas.csv");
  expect(screen.queryByRole("textbox")).toBeNull();
});
