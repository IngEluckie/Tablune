import type { ProjectSummary } from "./types";

export type ProjectEntryKind = "folder" | "table" | "markdown" | "script" | "canvas" | "notebook";
export interface ProjectEntry { id: string; name: string; kind: ProjectEntryKind; parentId: string | null; }
// Explorer preferences use stable IDs, never the displayed file names.
export type ProjectEntryOrder = Record<string, string[]>;
export type ProjectDropPosition = "before" | "after" | "inside";
export interface ProjectDrop { parentId: string | null; itemIds: string[]; }
export function projectEntryLabel(entry: ProjectEntry): string {
  const suffix = entry.kind === "table" ? /\.csv$/i : entry.kind === "markdown" ? /\.md$/i : null;
  return (suffix ? entry.name.replace(suffix, "") : entry.name) || entry.name;
}
function renameSuffix(entry: ProjectEntry): RegExp | null {
  return entry.kind === "table" ? /\.csv$/i : entry.kind === "markdown" ? /\.(md|markdown)$/i : entry.kind === "script" ? /\.py$/i : null;
}
export function projectEntryRenameLabel(entry: ProjectEntry): string {
  const suffix = renameSuffix(entry);
  return suffix ? entry.name.replace(suffix, "") : entry.name;
}
export function projectEntryRenamedName(entry: ProjectEntry, value: string): string {
  const suffix = renameSuffix(entry);
  const extension = suffix ? entry.name.match(suffix)?.[0] ?? "" : "";
  const base = (extension && suffix ? value.trim().replace(suffix, "") : value.trim()).trim();
  if (!base) throw new Error("Escribe un nombre para el elemento");
  return base + extension;
}
export function projectChildren(entries: ProjectEntry[], parentId: string | null, order: ProjectEntryOrder = {}) {
  const key = parentId ?? "";
  const ranks = new Map((Object.hasOwn(order, key) ? order[key] : []).map((id, index) => [id, index]));
  return entries.filter(e => e.parentId === parentId).sort((a, b) =>
    (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity)
    || Number(b.kind === "folder") - Number(a.kind === "folder")
    || a.name.localeCompare(b.name, undefined, { numeric: true }));
}
export function projectDrop(entries: ProjectEntry[], order: ProjectEntryOrder, itemId: string, targetId: string | null, position: ProjectDropPosition): ProjectDrop | null {
  const item = entries.find(e => e.id === itemId), target = entries.find(e => e.id === targetId);
  if (!item || itemId === targetId || (targetId === null && position !== "inside") || (targetId !== null && !target) || (position === "inside" && target && target.kind !== "folder")) return null;
  const parentId = position === "inside" ? targetId : target?.parentId ?? null;
  if (parentId && (parentId === itemId || entryAncestors(entries, parentId).includes(itemId))) return null;
  const siblings = projectChildren(entries, parentId, order).map(e => e.id);
  const itemIds = siblings.filter(id => id !== itemId);
  const index = position === "inside" ? itemIds.length : itemIds.indexOf(targetId!) + Number(position === "after");
  itemIds.splice(index, 0, itemId);
  if (item.parentId === parentId && siblings.every((id, index) => id === itemIds[index])) return null;
  return { parentId, itemIds };
}
export function applyProjectDrop(order: ProjectEntryOrder, itemId: string, drop: ProjectDrop): ProjectEntryOrder {
  const next = Object.fromEntries(Object.entries(order).map(([parent, ids]) => [parent, ids.filter(id => id !== itemId)]));
  next[drop.parentId ?? ""] = drop.itemIds;
  return next;
}
export function projectEntries(project: ProjectSummary): ProjectEntry[] {
  const organization = project.organization;
  const parent = (id: string) => organization?.itemFolders[id] ?? null;
  return [
    ...(organization?.folders ?? []).map(f => ({ ...f, kind: "folder" as const })),
    ...(project.notebooks ?? []).map(doc => ({ id: doc.id, name: doc.name, kind: "notebook" as const, parentId: parent(doc.id) })),
    ...(project.canvases ?? []).map(c => ({id:c.id,name:c.name,kind:"canvas" as const,parentId:parent(c.id)})),
    ...project.tables.map(t => ({ id: t.id, name: t.document.displayName, kind: "table" as const, parentId: parent(t.id) })),
    ...(project.markdown ?? []).map(d => ({ id: d.id, name: d.name, kind: "markdown" as const, parentId: parent(d.id) })),
    ...project.scripts.map(s => ({ id: s.id, name: s.name, kind: "script" as const, parentId: parent(s.id) })),
  ];
}
export function entryAncestors(entries: ProjectEntry[], id: string): string[] {
  const byId = new Map(entries.map(e => [e.id, e]));
  const result: string[] = [], seen = new Set([id]);
  let parent = byId.get(id)?.parentId;
  while (parent && !seen.has(parent) && result.length < 64) {
    seen.add(parent); result.unshift(parent); parent = byId.get(parent)?.parentId;
  }
  return result;
}
export function projectItemPath(project: ProjectSummary, id: string): string {
  const entries = projectEntries(project), byId = new Map(entries.map(e => [e.id, e]));
  return [...entryAncestors(entries, id), id].map(id => byId.get(id)?.name).filter(Boolean).join(" / ");
}
export function moveDestinations(entries: ProjectEntry[], id: string) {
  const children = new Map<string, string[]>();
  for (const entry of entries) if (entry.parentId) { const group = children.get(entry.parentId) ?? []; group.push(entry.id); children.set(entry.parentId, group); }
  const excluded = new Set<string>(), pending = [id];
  while (pending.length) { const next = pending.pop()!; if (excluded.has(next)) continue; excluded.add(next); pending.push(...children.get(next) ?? []); }
  return entries.filter(e => e.kind === "folder" && !excluded.has(e.id));
}
export function projectEntryPaths(entries: ProjectEntry[]) {
  const byId = new Map(entries.map(e => [e.id, e]));
  const paths = new Map<string, string>();
  for (const entry of entries) {
    const names = [entry.name], seen = new Set([entry.id]);
    let parent = entry.parentId;
    while (parent && !seen.has(parent) && names.length <= 64) { seen.add(parent); const folder = byId.get(parent); if (!folder) break; names.unshift(folder.name); parent = folder.parentId; }
    paths.set(entry.id, names.join(" / "));
  }
  return paths;
}
export function visibleProjectEntries(entries: ProjectEntry[], expanded: Set<string>, order: ProjectEntryOrder = {}) {
  const children = new Map<string | null, ProjectEntry[]>();
  for (const entry of entries) { const group = children.get(entry.parentId) ?? []; group.push(entry); children.set(entry.parentId, group); }
  const result: Array<ProjectEntry & { depth: number }> = [], seen = new Set<string>();
  const visit = (parent: string | null, depth: number) => {
    if (depth > 64) return;
    const group = children.get(parent) ?? [];
    for (const entry of projectChildren(group, parent, order)) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id); result.push({ ...entry, depth });
      if (entry.kind === "folder" && expanded.has(entry.id)) visit(entry.id, depth + 1);
    }
  };
  visit(null, 0); return result;
}
