// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { save } from "@tauri-apps/plugin-dialog";
import App from "./App";
import * as ipc from "./ipc";
import type { NotebookContent } from "./notebookModel";
import type { ProjectSummary } from "./types";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onCloseRequested: vi.fn().mockResolvedValue(() => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), open: vi.fn(), save: vi.fn() }));
vi.mock("./ipc");
vi.mock("./CsvWorkspace", () => ({ default: () => null }));

const notebook = {
  id: "notes",
  name: "Análisis",
  revision: 0,
};

const content: NotebookContent = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {},
  cells: [
    { id: "intro", cell_type: "markdown", source: "# Resultado", metadata: {} },
    { id: "calc", cell_type: "code", source: "6 * 7", metadata: {}, outputs: [], execution_count: null },
  ],
};

let summary: ProjectSummary;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  Range.prototype.getClientRects = () => document.createElement("div").getClientRects();
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  summary = {
    projectId: 8, persistentId: "notes-file", name: "Análisis", path: null,
    dirty: true, revision: "0", tables: [], scripts: [], standaloneNotebook: true, notebooks: [notebook],
  };
  vi.mocked(ipc.getWorkspaceSummary).mockResolvedValue({ documents: [], projects: [] });
  vi.mocked(ipc.getRecentFiles).mockResolvedValue([]);
  vi.mocked(ipc.recoveryAvailable).mockResolvedValue(false);
  vi.mocked(ipc.getPythonJobs).mockResolvedValue([]);
  vi.mocked(ipc.getPythonStatus).mockResolvedValue({ available: true, path: "/usr/bin/python3", version: "3.13", error: null });
  vi.mocked(ipc.newNotebook).mockResolvedValue(summary);
  vi.mocked(ipc.readNotebook).mockResolvedValue(content);
  vi.mocked(ipc.saveProject).mockImplementation(async (_id, path) => ({ ...summary, path, dirty: false }));
  vi.mocked(ipc.projectAction).mockImplementation(async () => ({ ...summary, revision: "1", notebooks: [{ ...notebook, revision: 1 }] }));
});

afterEach(cleanup);

it("creates a standalone notebook, runs with Shift+Enter and saves the cell result as ipynb", async () => {
  render(<App />);
  const create = await screen.findByRole("button", { name: /Nuevo cuaderno Python/ });
  await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(create);
  const editor = await screen.findByRole("region", { name: "Análisis" });
  expect(await within(editor).findByRole("heading", { name: "Resultado" })).toBeTruthy();
  expect(ipc.runNotebookCell).not.toHaveBeenCalled();

  vi.mocked(ipc.runNotebookCell).mockResolvedValue({
    executionCount: 1, failed: false, outputs: [{ output_type: "execute_result", data: { "text/plain": "42" } }],
  });
  fireEvent.keyDown(within(editor).getByLabelText("Celda 2 · Python", { selector: ".cm-content" }), { key: "Enter", shiftKey: true });
  expect(await within(editor).findByText("42")).toBeTruthy();
  expect(ipc.runNotebookCell).toHaveBeenCalledWith(8, "notes", "calc", expect.any(String), null);

  vi.mocked(save).mockResolvedValue("/tmp/analisis");
  fireEvent.keyDown(window, { key: "s", ctrlKey: true });
  await waitFor(() => expect(ipc.saveProject).toHaveBeenCalledWith(8, "/tmp/analisis.ipynb"));
  expect(ipc.projectAction).toHaveBeenCalledWith(8, expect.objectContaining({
    kind: "updateNotebook",
    content: expect.objectContaining({ cells: expect.arrayContaining([
      expect.objectContaining({ id: "calc", execution_count: 1, outputs: expect.arrayContaining([
        expect.objectContaining({ data: { "text/plain": "42" } }),
      ]) }),
    ]) }),
  }));
});

it("opens a notebook from a recent file and displays saved output without starting Python", async () => {
  const path = "/tmp/analisis.ipynb";
  vi.mocked(ipc.getRecentFiles).mockResolvedValue([{ path, kind: "notebook" }]);
  vi.mocked(ipc.openProject).mockResolvedValue({ ...summary, path, dirty: false });
  vi.mocked(ipc.readNotebook).mockResolvedValue({
    ...content,
    cells: [{ ...content.cells[1], outputs: [{ output_type: "display_data", data: { "text/html": "<button>Ejecutar HTML</button>", "text/plain": "Resultado portátil" } }] }],
  });
  render(<App />);
  fireEvent.click(await screen.findByText("analisis.ipynb", { exact: true }));
  expect(await within(await screen.findByRole("region", { name: "Análisis" })).findByText("Resultado portátil")).toBeTruthy();
  expect(ipc.openProject).toHaveBeenCalledWith(path);
  expect(ipc.openSession).not.toHaveBeenCalled();
  expect(ipc.runNotebookCell).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Ejecutar HTML" })).toBeNull();
});

it("keeps the Markdown mode toggle immediately before the move buttons", async () => {
  const project = { ...summary, standaloneNotebook: false, dirty: false };
  vi.mocked(ipc.getWorkspaceSummary).mockResolvedValue({ documents: [], projects: [project] });

  render(<App />);
  const cell = within(await screen.findByRole("article", { name: "Celda 1 · Markdown" }));
  const moveUp = cell.getByRole("button", { name: "Subir celda 1" });
  const edit = cell.getByRole("button", { name: "Editar Markdown" });
  expect(edit.closest("header")).toBe(moveUp.closest("header"));
  expect(edit.nextElementSibling).toBe(moveUp);

  fireEvent.click(edit);
  fireEvent.change(cell.getByRole("textbox", { name: "Celda 1 · Markdown" }), { target: { value: "# Actualizado" } });
  const preview = cell.getByRole("button", { name: "Vista previa" });
  expect(preview.nextElementSibling).toBe(moveUp);
  fireEvent.click(preview);
  expect(cell.getByRole("heading", { name: "Actualizado" })).toBeTruthy();
});

it.each([
  { standalone: true, context: "standalone notebook" },
  { standalone: false, context: "project notebook" },
])("puts the $context controls in File and binds them to the active notebook", async ({ standalone }) => {
  const alternate = { id: "alternate", name: "Segundo cuaderno", revision: 0 };
  const project = {
    ...summary,
    standaloneNotebook: standalone,
    notebooks: standalone ? [notebook] : [notebook, alternate],
  };
  vi.mocked(ipc.getWorkspaceSummary).mockResolvedValue({ documents: [], projects: [project] });
  vi.mocked(ipc.readNotebook).mockImplementation(async (_projectId, id) =>
    id === alternate.id ? { ...content, cells: [] } : content);
  vi.mocked(ipc.projectAction).mockResolvedValue(project);
  vi.mocked(ipc.restartNotebook).mockResolvedValue(undefined);

  render(<App />);
  const editor = within(await screen.findByRole("region", { name: notebook.name }));
  await editor.findByRole("article", { name: "Celda 2 · Python" });
  expect(editor.queryByRole("button", { name: "Ejecutar todo" })).toBeNull();
  const file = screen.getByRole("button", { name: "File" });
  fireEvent.click(file);
  const controls = () => within(screen.getByRole("group", { name: "Acciones del cuaderno" }));
  expect(within(screen.getByRole("region", { name: "File options" })).getByRole("group", { name: "Acciones del cuaderno" })).toBeTruthy();
  for (const name of ["+ Python", "+ Markdown", "Ejecutar todo", "Interrumpir", "Reiniciar kernel", "Elegir entorno Python"]) {
    expect(controls().getByRole("button", { name })).toBeTruthy();
  }
  fireEvent.click(controls().getByRole("button", { name: "+ Markdown" }));
  expect(await editor.findByRole("article", { name: "Celda 3 · Markdown" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "View" }));
  expect(screen.queryByRole("group", { name: "Acciones del cuaderno" })).toBeNull();
  fireEvent.click(file);
  if (!standalone) {
    fireEvent.click(screen.getByRole("treeitem", { name: /Segundo cuaderno/ }));
    await screen.findByRole("region", { name: alternate.name });
    await waitFor(() => expect((controls().getByRole("button", { name: "Ejecutar todo" }) as HTMLButtonElement).disabled).toBe(true));
  }
  fireEvent.click(controls().getByRole("button", { name: "Reiniciar kernel" }));
  await waitFor(() => expect(ipc.restartNotebook).toHaveBeenCalledWith(project.projectId, standalone ? notebook.id : alternate.id));
});

it("shows printed output in the project cell and reports a later run without output", async () => {
  const project = { ...summary, standaloneNotebook: false, dirty: false };
  vi.mocked(ipc.getWorkspaceSummary).mockResolvedValue({ documents: [], projects: [project] });
  vi.mocked(ipc.projectAction).mockResolvedValue(project);
  vi.mocked(ipc.readNotebook).mockResolvedValue({
    ...content,
    cells: [{ ...content.cells[1], source: "print(2+2)" }],
  });
  vi.mocked(ipc.runNotebookCell)
    .mockResolvedValueOnce({ executionCount: 1, failed: false, outputs: [
      { output_type: "stream", name: "stdout", text: "4\n" },
    ] })
    .mockResolvedValueOnce({ executionCount: 2, failed: false, outputs: [] });

  render(<App />);
  const cell = within(await screen.findByRole("article", { name: "Celda 1 · Python" }));
  const run = cell.getByRole("button", { name: /^Ejecutar$/ });
  await waitFor(() => expect((run as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(run);
  expect(await cell.findByText("4")).toBeTruthy();
  expect(cell.getByRole("button", { name: "Borrar salida" })).toBeTruthy();
  expect(await screen.findByText("Ejecución completada", { exact: true })).toBeTruthy();

  fireEvent.click(run);
  expect(await screen.findByText("Ejecución completada sin salida")).toBeTruthy();
  expect(cell.queryByText("4")).toBeNull();
  expect(cell.getByRole("button", { name: /^Ejecutar$/ })).toBeTruthy();
});
