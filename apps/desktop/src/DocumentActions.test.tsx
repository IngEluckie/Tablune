// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import DocumentActions from "./DocumentActions";
import { useEditorHistory } from "./editorHistory";
import { SaveCoordinator } from "./saveCoordinator";
import PythonMacroEditor from "./PythonMacroEditor";

afterEach(cleanup);
const coordinator = () => {
  const saves = new SaveCoordinator();
  saves.reconcile([{ id: "project:1", preferenceKey: "test", path: "/tmp/test.tablune", dirty: false, revision: "0", save: async () => {} }]);
  return saves;
};

it("routes the shared arrows to the focused visible editor and falls back after navigation", () => {
  const tableUndo = vi.fn(), pythonUndo = vi.fn();
  function Editor({ id, hidden = false, undo }: { id: string; hidden?: boolean; undo: () => void }) {
    const binding = useEditorHistory({ id, scope: "project:1", canUndo: true, canRedo: false, undo, redo: () => {} });
    return <div hidden={hidden}><div {...binding}><input aria-label={id} /></div></div>;
  }
  const saves = coordinator();
  const content = (hidden = false) => <><DocumentActions coordinator={saves} targetId="project:1" editorId="table" /><Editor id="table" undo={tableUndo} /><Editor id="python" hidden={hidden} undo={pythonUndo} /></>;
  const view = render(content());
  fireEvent.focus(screen.getByLabelText("python")); fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(pythonUndo).toHaveBeenCalledOnce(); expect(tableUndo).not.toHaveBeenCalled();
  view.rerender(content(true)); fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(tableUndo).toHaveBeenCalledOnce();
  expect((screen.getByRole("button", { name: "Redo" }) as HTMLButtonElement).disabled).toBe(true);
  saves.dispose();
});

it("undoes and redoes real Python edits after a save acknowledgement without rebuilding its history", () => {
  const saves = coordinator(), onChange = vi.fn();
  const content = (value: string) => <><DocumentActions coordinator={saves} targetId="project:1" editorId="python" /><PythonMacroEditor historyId="python" historyScope="project:1" value={value} disabled={false} onChange={onChange} /></>;
  const mounted = render(content("value = 1"));
  const textbox = screen.getByRole("textbox", { name: "Macro code" });
  const view = EditorView.findFromDOM(textbox)!;
  act(() => { view.dispatch({ changes: { from: 8, to: 9, insert: "2" } }); view.focus(); });
  mounted.rerender(content("value = 2"));
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(view.state.doc.toString()).toBe("value = 1");
  fireEvent.click(screen.getByRole("button", { name: "Redo" }));
  expect(view.state.doc.toString()).toBe("value = 2");
  expect(onChange).toHaveBeenLastCalledWith("value = 2");
  saves.dispose();
});

it("uses an accessible icon to toggle autosave and preserves the disabled state", () => {
  const saves = coordinator();
  const view = render(<DocumentActions coordinator={saves} targetId="project:1" />);
  const toggle = screen.getByRole("switch", { name: "Autoguardado" });
  expect(toggle.tagName).toBe("BUTTON");
  expect(toggle.textContent).toBe("");
  expect(toggle.querySelector("svg")).toBeTruthy();
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(toggle.title).toContain("activado");
  fireEvent.click(toggle);
  expect(saves.status("project:1")?.enabled).toBe(false);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.title).toContain("desactivado");
  fireEvent.click(toggle);
  expect(saves.status("project:1")?.enabled).toBe(true);
  view.rerender(<DocumentActions coordinator={saves} targetId="project:1" disabled />);
  fireEvent.click(toggle);
  expect(toggle).toHaveProperty("disabled", true);
  expect(saves.status("project:1")?.enabled).toBe(true);
  saves.dispose();
});

it("keeps every save state readable through labels and tooltips and retries failed saves", async () => {
  const saves = new SaveCoordinator();
  const save = vi.fn().mockResolvedValue(undefined);
  const target = { id: "project:1", preferenceKey: "test", path: null as string | null, dirty: false, revision: "0", save };
  saves.reconcile([target]);
  render(<DocumentActions coordinator={saves} targetId="project:1" />);
  const location = screen.getByRole("status", { name: "Pendiente de ubicación" });
  expect(location.title).toContain("Elige una ubicación");
  expect(location.querySelector("svg")).toBeTruthy();
  act(() => saves.reconcile([{ ...target, path: "/tmp/test.tablune", dirty: true, revision: "1" }]));
  const pending = screen.getByRole("status", { name: "Cambios pendientes" });
  expect(pending.querySelector(".visually-hidden")?.textContent).toBe("Cambios pendientes");
  let finish!: () => void;
  const pendingSave = new Promise<void>(resolve => { finish = resolve; });
  let operation!: Promise<void>;
  act(() => { operation = saves.run("project:1", () => pendingSave); });
  expect(screen.getByRole("status", { name: "Guardando…" }).querySelector(".save-icon-saving")).toBeTruthy();
  act(() => saves.reconcile([{ ...target, path: "/tmp/test.tablune", revision: "1" }]));
  await act(async () => { finish(); await operation; });
  expect(screen.getByRole("status", { name: "Guardado" }).title).toBe("Guardado");
  await act(async () => {
    await expect(saves.run("project:1", async () => { throw new Error("Disco lleno"); })).rejects.toThrow("Disco lleno");
  });
  expect(screen.getByRole("status", { name: "Error al guardar" }).title).toContain("Disco lleno");
  const retry = screen.getByRole("button", { name: "Reintentar guardado" });
  expect(retry.textContent).toBe("");
  fireEvent.click(retry);
  await waitFor(() => expect(screen.getByRole("status", { name: "Guardado" })).toBeTruthy());
  expect(save).toHaveBeenCalledOnce();
  saves.dispose();
});
