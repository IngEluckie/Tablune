import { expect, it } from "vitest";
import { applyProjectDrop, entryAncestors, moveDestinations, projectDrop, projectEntries, projectEntryLabel, projectEntryRenameLabel, projectEntryRenamedName, projectItemPath, visibleProjectEntries, type ProjectEntry } from "./projectTree";
import type { ProjectSummary } from "./types";

const entries: ProjectEntry[] = [
  { id: "a", name: "Datos", kind: "folder", parentId: null },
  { id: "b", name: "Origen", kind: "folder", parentId: "a" },
  { id: "t", name: "Table", kind: "table", parentId: "b" },
  { id: "d", name: "Notas.md", kind: "markdown", parentId: "a" },
  { id: "s", name: "Clean.py", kind: "script", parentId: "a" },
  { id: "c", name: "Archivo", kind: "folder", parentId: null },
];
it("keeps mixed content in its actual parent and sorts folders first", () => {
  expect(visibleProjectEntries(entries, new Set()).map(e => e.id)).toEqual(["c", "a"]);
  const visible = visibleProjectEntries(entries, new Set(["a", "b"]));
  expect(visible.map(e => [e.id, e.depth])).toEqual([["c", 0], ["a", 0], ["b", 1], ["t", 2], ["s", 1], ["d", 1]]);
});
it("excludes the dragged folder and every descendant from possible move destinations", () => {
  expect(moveDestinations(entries, "a").map(e => e.id)).toEqual(["c"]);
  expect(moveDestinations(entries, "t").map(e => e.id)).toEqual(["a", "b", "c"]);
  expect(entryAncestors(entries, "t")).toEqual(["a", "b"]);
});
it("supports old projects with no organization and follows new paths without changing IDs", () => {
  const project: ProjectSummary = { projectId: 1, persistentId: "p", name: "Project", path: null, dirty: false, revision: "0", tables: [], scripts: [{ id: "s", name: "Clean.py", code: "", revision: 0, inputTableId: null }] };
  expect(projectItemPath(project, "s")).toBe("Clean.py");
  project.organization = { folders: [{ id: "a", name: "Procesos", parentId: null }], itemFolders: { s: "a" } };
  expect(projectItemPath(project, "s")).toBe("Procesos / Clean.py");
  expect(projectEntries(project).find(e => e.id === "s")?.kind).toBe("script");
});
it("hides only the matching final CSV and Markdown suffix without mutating entry identity", () => {
  const cases = [
    ["table", "Ventas.CSV", "Ventas"], ["markdown", "Notas.v2.md", "Notas.v2"],
    ["markdown", "Notas.MD", "Notas"], ["table", "Ventas.csv.backup", "Ventas.csv.backup"],
    ["markdown", "Notas.markdown", "Notas.markdown"], ["script", "Clean.md", "Clean.md"],
    ["folder", "Datos.csv", "Datos.csv"], ["table", "Table", "Table"], ["markdown", ".md", ".md"],
  ] as const;
  for (const [kind, name, label] of cases) {
    const entry = { id: "stable", kind, name, parentId: null };
    expect(projectEntryLabel(entry)).toBe(label);
    expect(entry).toEqual({ id: "stable", kind, name, parentId: null });
  }
});
it("orders siblings by stable ID, preserves nested trees, and appends new items after a custom order", () => {
  const order = { a: ["d", "b", "s"], "": ["a", "c"] };
  const renamed = entries.map(e => e.id === "d" ? { ...e, name: "ZZZ.md" } : e);
  const added: ProjectEntry = { id: "new", name: "AAA.csv", kind: "table", parentId: "a" };
  expect(visibleProjectEntries([...renamed, added], new Set(["a", "b"]), order).map(e => e.id)).toEqual(["a", "d", "b", "t", "s", "new", "c"]);
  expect(visibleProjectEntries(entries.filter(e => e.id !== "d"), new Set(["a"]), order).map(e => e.id)).toEqual(["a", "b", "s", "c"]);
});
it("edits the base name and preserves the actual extension without duplicating typed suffixes", () => {
  for (const [kind, name, label, value, expected] of [
    ["markdown", "Notas.md", "Notas", " Resumen ", "Resumen.md"],
    ["markdown", "Notas.MD", "Notas", "Resumen.md", "Resumen.MD"],
    ["markdown", "Notas.markdown", "Notas", "Resumen.md", "Resumen.markdown"],
    ["table", "Ventas.csv", "Ventas", "Presupuesto", "Presupuesto.csv"],
    ["table", "Ventas.CSV", "Ventas", "Presupuesto.csv", "Presupuesto.CSV"],
    ["table", "Table", "Table", "Presupuesto", "Presupuesto"],
    ["script", "Clean.py", "Clean", "Prepare", "Prepare.py"],
    ["folder", "Datos.md", "Datos.md", "Resumen", "Resumen"],
  ] as const) {
    const entry = { id: "stable", kind, name, parentId: null };
    expect(projectEntryRenameLabel(entry)).toBe(label);
    expect(projectEntryRenamedName(entry, value)).toBe(expected);
  }
  expect(() => projectEntryRenamedName(entries[3], "  ")).toThrow("Escribe un nombre");
  expect(() => projectEntryRenamedName(entries[3], ".md")).toThrow("Escribe un nombre");
});
it("resolves before, after, folder, and root drops while rejecting cycles and no-ops", () => {
  expect(projectDrop(entries, {}, "s", "d", "after")).toEqual({ parentId: "a", itemIds: ["b", "d", "s"] });
  const before = projectDrop(entries, {}, "t", "d", "before")!;
  expect(before).toEqual({ parentId: "a", itemIds: ["b", "s", "t", "d"] });
  expect(applyProjectDrop({ b: ["t"], "": ["c", "a"] }, "t", before)).toEqual({ b: [], "": ["c", "a"], a: ["b", "s", "t", "d"] });
  expect(projectDrop(entries, {}, "t", "c", "inside")).toEqual({ parentId: "c", itemIds: ["t"] });
  expect(projectDrop(entries, {}, "t", null, "inside")).toEqual({ parentId: null, itemIds: ["c", "a", "t"] });
  for (const [item, target, position] of [["a", "b", "inside"], ["a", "t", "before"], ["d", "d", "after"], ["t", "t", "before"], ["d", "s", "after"], ["missing", "d", "before"], ["t", "missing", "inside"], ["t", "d", "inside"]] as const) {
    expect(projectDrop(entries, {}, item, target, position)).toBeNull();
  }
});
