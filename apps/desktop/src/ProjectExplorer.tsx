import { type DragEvent, type KeyboardEvent, type MouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { applyProjectDrop, entryAncestors, moveDestinations, projectDrop, projectEntries, projectEntryLabel, projectEntryRenameLabel, projectEntryRenamedName, projectEntryPaths, visibleProjectEntries, type ProjectDropPosition, type ProjectEntry, type ProjectEntryKind, type ProjectEntryOrder } from "./projectTree";
import type { ProjectAction, ProjectSummary } from "./types";
import type { ProjectTab } from "./useWorkspace";

const DRAG_TYPE = "application/x-tablune-project-item";
const labels = { folder: "Carpeta", notebook: "Cuaderno Python", table: "Tabla", markdown: "Documento", script: "Script", canvas: "Lienzo" };
type Dialog = { kind: "create" | "rename" | "move"; id: string | null; parentId: string | null };
type DropTarget = { id: string | null; position: ProjectDropPosition };
type InlineRename = { id: string; value: string };
function readState(key: string): { expanded: string[]; selected: string | null; order: ProjectEntryOrder; restored: boolean } {
  try {
    const state = JSON.parse(localStorage.getItem(key) ?? "null");
    if (Array.isArray(state?.expanded)) {
      const order = state.order && typeof state.order === "object" && !Array.isArray(state.order)
        ? Object.fromEntries(Object.entries(state.order).filter(([, ids]) => Array.isArray(ids)).map(([parent, ids]) => [parent, [...new Set((ids as unknown[]).filter((id): id is string => typeof id === "string"))]])) : {};
      return { expanded: state.expanded.filter((id: unknown) => typeof id === "string"), selected: typeof state.selected === "string" ? state.selected : null, order, restored: true };
    }
  } catch { /* Use an empty explorer when storage is unavailable. */ }
  return { expanded: [], selected: null, order: {}, restored: false };
}
function ItemIcon({ kind, open }: { kind: ProjectEntryKind; open?: boolean }) {
  return kind === "folder" ? <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><path d={open ? "M2 7V4.5h6l2 2h7v2M2 8.5h16l-2 7H3z" : "M2 5h6l2 2h7v9H2z"} /></svg> : <span aria-hidden="true">{kind === "canvas" ? "◇" : kind === "table" ? "▤" : kind === "markdown" ? "▧" : kind === "notebook" ? "▥" : "⌘"}</span>;
}
export default function ProjectExplorer({ project, active, editor, disabled, onAction, onOpen, onCreate, onImport, onRename, onCommitRename, onDelete, onExport, onDuplicate, onFunctions }: {
  project: ProjectSummary;
  active?: ProjectTab | null;
  editor?: ProjectTab | null;
  disabled: boolean;
  onAction: (action: ProjectAction) => Promise<ProjectSummary>;
  onOpen: (tab: ProjectTab) => void;
  onCreate: (kind: Exclude<ProjectEntryKind, "folder">, parentId: string | null) => void;
  onImport: (kind: Exclude<ProjectEntryKind, "folder">, parentId: string | null) => void;
  onRename: (tab: ProjectTab) => void;
  onCommitRename: (tab: ProjectTab, name: string) => Promise<void>;
  onDelete: (tab: ProjectTab) => void;
  onExport: (tab: ProjectTab) => void;
  onDuplicate: (tableId: string) => void;
  onFunctions: () => void;
}) {
  const key = `tablune.explorer.${project.persistentId}`;
  const [restoredState] = useState(() => readState(key));
  const previousOpening = useRef<{ initialized: boolean; active?: string; editor?: string }>({ initialized: false });
  const [expanded, setExpanded] = useState(() => new Set(restoredState.expanded));
  const [selected, setSelected] = useState(restoredState.selected);
  const [order, setOrder] = useState(restoredState.order);
  const [menu, setMenu] = useState<{ id: string | null; x: number; y: number } | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [renaming, setRenaming] = useState<InlineRename | null>(null);
  const renameRef = useRef<InlineRename | null>(null), renameField = useRef<HTMLInputElement>(null);
  const renamePending = useRef(false), focusAfterRename = useRef<string | null>(null);
  const lastNameClick = useRef<{ id: string; time: number } | null>(null);
  const draggedId = useRef<string | null>(null);
  const treeRef = useRef<HTMLDivElement>(null), menuRef = useRef<HTMLDivElement>(null), fieldRef = useRef<HTMLInputElement>(null);
  const entries = useMemo(() => projectEntries(project), [project]);
  const paths = useMemo(() => projectEntryPaths(entries), [entries]);
  const path = (id: string) => paths.get(id) ?? "";
  const visible = visibleProjectEntries(entries, expanded, order);
  const dropEntry = entries.find(e => e.id === dropTarget?.id);
  const dropIndex = visible.findIndex(e => e.id === dropTarget?.id);
  let indicatorIndex = dropIndex;
  if (dropIndex >= 0 && dropTarget?.position === "after" && dropEntry?.kind === "folder") {
    while (indicatorIndex + 1 < visible.length && visible[indicatorIndex + 1].depth > visible[dropIndex].depth) indicatorIndex++;
  }
  const dropDescription = !dropTarget ? "" : dropTarget.position === "inside"
    ? `Soltar al final de ${dropEntry ? projectEntryLabel(dropEntry) : project.name}`
    : `Soltar ${dropTarget.position === "before" ? "antes" : "después"} de ${dropEntry ? projectEntryLabel(dropEntry) : ""}`;
  const selectedEntry = entries.find(e => e.id === selected);
  const parentId = selectedEntry?.kind === "folder" ? selectedEntry.id : selectedEntry?.parentId ?? null;
  const locked = disabled || working;
  const tabStop = visible.some(e => e.id === selected) ? selected : visible[0]?.id;
  useEffect(() => {
    const previous = previousOpening.current;
    const restoring = !previous.initialized && restoredState.restored;
    const opening = editor?.kind !== "functions" && editor?.id && editor.id !== previous.editor ? editor.id : active?.id !== previous.active ? active?.id : undefined;
    previousOpening.current = { initialized: true, active: active?.id, editor: editor?.id };
    if (!opening || restoring) return;
    setSelected(opening);
    setExpanded(current => new Set([...current, ...entryAncestors(projectEntries(project), opening)]));
    // Opening an editor reveals its ancestors; ordinary folder selection stays independent.
  }, [active?.id, editor?.id]);
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify({ expanded: [...expanded], selected, order })); } catch { /* Preserve the in-memory state. */ }
  }, [key, expanded, selected, order]);
  useEffect(() => { if (dialog) fieldRef.current?.focus(); }, [dialog]);
  useEffect(() => {
    if (renaming && !working) { renameField.current?.focus(); renameField.current?.select(); }
    else if (!renaming && focusAfterRename.current) { focusItem(focusAfterRename.current); focusAfterRename.current = null; }
  }, [renaming?.id, working]);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const close = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(null); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [menu]);
  const toggle = (id: string, open?: boolean) => setExpanded(current => { const next = new Set(current); (open ?? !next.has(id)) ? next.add(id) : next.delete(id); return next; });
  const focusItem = (id: string) => treeRef.current?.querySelector<HTMLButtonElement>(`[data-entry-id="${id}"]`)?.focus();
  const openEntry = (entry: ProjectEntry) => { setSelected(entry.id); if (entry.kind === "folder") toggle(entry.id); else onOpen({ kind: entry.kind, id: entry.id }); };
  const updateRename = (next: InlineRename | null) => { renameRef.current = next; setRenaming(next); };
  const finishRename = (id: string, restoreFocus = true) => { focusAfterRename.current = restoreFocus ? id : null; updateRename(null); lastNameClick.current = null; };
  const clickEntry = (event: MouseEvent, entry: ProjectEntry) => {
    const onName = event.target instanceof Element && event.target.closest(".project-tree-name");
    const previous = lastNameClick.current;
    const time = performance.now();
    if (!locked && onName && event.detail === 1) {
      // Two distinct clicks rename; the second click of a normal double-click does not.
      if (selected === entry.id && previous?.id === entry.id && time - previous.time >= 500) {
        lastNameClick.current = null; setError(""); setMenu(null);
        updateRename({ id: entry.id, value: projectEntryRenameLabel(entry) });
        return;
      }
      lastNameClick.current = { id: entry.id, time };
    } else lastNameClick.current = null;
    openEntry(entry);
  };
  const commitRename = async (restoreFocus = false) => {
    const draft = renameRef.current;
    if (!draft || locked || renamePending.current) return;
    const entry = entries.find(e => e.id === draft.id);
    if (!entry) { finishRename(draft.id, restoreFocus); return; }
    let name: string;
    try { name = projectEntryRenamedName(entry, draft.value); }
    catch (e) { setError(String(e)); renameField.current?.focus(); return; }
    if (name === entry.name) { finishRename(entry.id, restoreFocus); return; }
    renamePending.current = true; setWorking(true); setError("");
    try {
      if (entry.kind === "folder") await onAction({ kind: "renameFolder", folderId: entry.id, name });
      else await onCommitRename({ kind: entry.kind, id: entry.id }, name);
      finishRename(entry.id, restoreFocus);
    } catch (e) { setError(String(e)); }
    finally { renamePending.current = false; setWorking(false); }
  };
  const startDialog = (kind: Dialog["kind"], entry: ProjectEntry | undefined) => {
    setError(""); setMenu(null); setValue(kind === "create" ? "Nueva carpeta" : kind === "rename" ? entry?.name ?? "" : entry?.parentId ?? "");
    setDialog({ kind, id: entry?.id ?? null, parentId });
  };
  const run = async (action: ProjectAction) => { setWorking(true); setError(""); try { return await onAction(action); } catch (e) { setError(String(e)); return null; } finally { setWorking(false); } };
  const move = async (id: string, destination: string | null) => {
    const next = await run({ kind: "moveItem", itemId: id, folderId: destination });
    if (next) { setSelected(id); setExpanded(current => new Set([...current, ...entryAncestors(projectEntries(next), id)])); setDialog(null); }
  };
  const rowTarget = (event: DragEvent, entry: ProjectEntry): DropTarget => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = rect.height ? (event.clientY - rect.top) / rect.height : 0.5;
    return { id: entry.id, position: entry.kind === "folder" && ratio >= 0.25 && ratio <= 0.75 ? "inside" : ratio < 0.5 ? "before" : "after" };
  };
  const drop = async (event: DragEvent, target: DropTarget) => {
    event.preventDefault(); event.stopPropagation(); setDropTarget(null);
    const sourceId = draggedId.current;
    draggedId.current = null;
    if (locked || !sourceId) return;
    try {
      const item = JSON.parse(event.dataTransfer.getData(DRAG_TYPE));
      if (item.projectId !== project.projectId || item.id !== sourceId) return;
      const destination = projectDrop(entries, order, sourceId, target.id, target.position);
      if (!destination) return;
      // Only changing folders mutates the project. Reordering is a local explorer preference.
      if (entries.find(e => e.id === sourceId)?.parentId !== destination.parentId) {
        const next = await run({ kind: "moveItem", itemId: sourceId, folderId: destination.parentId });
        if (!next) return;
        setExpanded(current => new Set([...current, ...entryAncestors(projectEntries(next), sourceId)]));
      }
      setOrder(current => applyProjectDrop(current, sourceId, destination));
      setSelected(sourceId);
    } catch { /* Ignore external files and drags from another application. */ }
  };
  const dragOver = (event: DragEvent, target: DropTarget) => {
    if (locked || !draggedId.current || !Array.from(event.dataTransfer.types).includes(DRAG_TYPE)) return;
    event.preventDefault(); event.stopPropagation();
    const valid = projectDrop(entries, order, draggedId.current, target.id, target.position);
    event.dataTransfer.dropEffect = valid ? "move" : "none";
    setDropTarget(valid ? target : null);
  };
  const dragLeave = (event: DragEvent) => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropTarget(null);
  };
  const keyboard = (event: KeyboardEvent, entry: ProjectEntry) => {
    lastNameClick.current = null;
    const index = visible.findIndex(e => e.id === entry.id);
    let next: string | undefined;
    if (event.key === "ArrowDown") next = visible[Math.min(index + 1, visible.length - 1)]?.id;
    else if (event.key === "ArrowUp") next = visible[Math.max(0, index - 1)]?.id;
    else if (event.key === "Home") next = visible[0]?.id;
    else if (event.key === "End") next = visible.at(-1)?.id;
    else if (event.key === "ArrowRight" && entry.kind === "folder") { if (!expanded.has(entry.id)) toggle(entry.id, true); else next = visible[index + 1]?.parentId === entry.id ? visible[index + 1].id : undefined; }
    else if (event.key === "ArrowLeft") { if (entry.kind === "folder" && expanded.has(entry.id)) toggle(entry.id, false); else next = entry.parentId ?? undefined; }
    else if (event.key === "F2" && !locked) { entry.kind === "folder" ? startDialog("rename", entry) : onRename({ kind: entry.kind, id: entry.id }); }
    else return;
    event.preventDefault(); event.stopPropagation(); if (next) { setSelected(next); focusItem(next); }
  };
  const menuEntry = entries.find(e => e.id === menu?.id);
  const current = entries.find(e => e.id === dialog?.id);
  const destinations = moveDestinations(entries, current?.id ?? "");
  return <div className="project-explorer">
    <div className="project-explorer-heading"><strong>EXPLORADOR</strong><div>
      <button disabled={locked} aria-label="Nuevo elemento" aria-haspopup="menu" onClick={event => { const r = event.currentTarget.getBoundingClientRect(); setMenu({ id: null, x: r.left, y: r.bottom }); }}>＋</button>
      <button aria-label="Contraer todas las carpetas" onClick={() => setExpanded(new Set())}>⊟</button>
    </div></div>
    <button className={`project-explorer-root${dropTarget?.id === null ? " drop-target" : ""}`} aria-label={`Raíz de ${project.name}`} onClick={() => setSelected(null)} onDragOver={event => dragOver(event, { id: null, position: "inside" })} onDragLeave={dragLeave} onDrop={event => void drop(event, { id: null, position: "inside" })}><ItemIcon kind="folder" open />{project.name}</button>
    {dialog && <form className="explorer-dialog" aria-label={dialog.kind === "create" ? "Nueva carpeta" : dialog.kind === "rename" ? "Renombrar carpeta" : "Mover elemento"} onSubmit={async event => {
      event.preventDefault(); if (locked) return;
      if (dialog.kind === "move" && current) { await move(current.id, value || null); return; }
      const next = await run(dialog.kind === "create" ? { kind: "createFolder", name: value, parentId: dialog.parentId } : { kind: "renameFolder", folderId: dialog.id!, name: value });
      if (next) { if (dialog.kind === "create") { const folder = next.organization?.folders.at(-1); if (folder) { setSelected(folder.id); setExpanded(current => new Set([...current, ...entryAncestors(projectEntries(next), folder.id), folder.id])); } } setDialog(null); }
    }} onKeyDown={event => { if (event.key === "Escape") { setDialog(null); event.stopPropagation(); } }}>
      <strong>{dialog.kind === "create" ? "Nueva carpeta" : dialog.kind === "rename" ? "Renombrar carpeta" : `Mover ${current?.name ?? "elemento"}`}</strong>
      {dialog.kind === "move" ? <label>Destino<select aria-label="Carpeta de destino" value={value} disabled={locked} onChange={e => setValue(e.target.value)}><option value="">{project.name} (raíz)</option>{destinations.map(f => <option key={f.id} value={f.id}>{path(f.id)}</option>)}</select></label>
        : <label>Nombre<input ref={fieldRef} aria-label="Nombre de carpeta" maxLength={240} required disabled={locked} value={value} onChange={e => setValue(e.target.value)} /></label>}
      {dialog.kind === "create" && <p>Dentro de: {dialog.parentId ? path(dialog.parentId) : project.name}</p>}
      <div><button disabled={locked} type="submit">{working ? "Guardando…" : dialog.kind === "move" ? "Mover" : "Guardar"}</button><button disabled={working} type="button" onClick={() => setDialog(null)}>Cancelar</button></div>
    </form>}
    {error && <p className="explorer-error" role="alert">{error}</p>}
    <div className="project-explorer-tree" ref={treeRef} role="tree" aria-label="Elementos del proyecto" onDragOver={event => { if (event.target === event.currentTarget) dragOver(event, { id: null, position: "inside" }); }} onDragLeave={dragLeave} onDrop={event => { if (event.target === event.currentTarget) void drop(event, { id: null, position: "inside" }); }}>
      {visible.map((entry, index) => <div className={`project-tree-row${selected === entry.id ? " selected" : ""}${dropTarget?.id === entry.id && dropTarget.position === "inside" ? " drop-target" : ""}`} key={entry.id} style={{ paddingLeft: entry.depth * 14 }}
        onDragOver={event => dragOver(event, rowTarget(event, entry))} onDragLeave={dragLeave} onDrop={event => void drop(event, rowTarget(event, entry))}
        onContextMenu={event => { if (event.target instanceof HTMLInputElement) return; event.preventDefault(); if (locked) return; setSelected(entry.id); setMenu({ id: entry.id, x: event.clientX, y: event.clientY }); }}>
        <button hidden={renaming?.id === entry.id} role="treeitem" data-entry-id={entry.id} aria-level={entry.depth + 1} aria-selected={selected === entry.id} aria-expanded={entry.kind === "folder" ? expanded.has(entry.id) : undefined}
          tabIndex={tabStop === entry.id ? 0 : -1} title={path(entry.id)} aria-label={`${labels[entry.kind]} ${entry.name}`} draggable={!locked}
          onDragStart={event => { if (locked) { event.preventDefault(); return; } lastNameClick.current = null; setMenu(null); draggedId.current = entry.id; event.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ projectId: project.projectId, id: entry.id })); event.dataTransfer.effectAllowed = "move"; }} onDragEnd={() => { draggedId.current = null; setDropTarget(null); }}
          onClick={event => clickEntry(event, entry)} onKeyDown={event => keyboard(event, entry)}>
          <span className="project-tree-chevron" aria-hidden="true">{entry.kind === "folder" ? expanded.has(entry.id) ? "⌄" : "›" : ""}</span><ItemIcon kind={entry.kind} open={expanded.has(entry.id)} /><span className="project-tree-name">{projectEntryLabel(entry)}</span>
        </button>
        {renaming?.id === entry.id && <div className="project-tree-rename" role="treeitem" aria-level={entry.depth + 1} aria-selected="true">
          <span className="project-tree-chevron" aria-hidden="true">{entry.kind === "folder" ? expanded.has(entry.id) ? "⌄" : "›" : ""}</span><ItemIcon kind={entry.kind} open={expanded.has(entry.id)} />
          <input ref={renameField} aria-label={`Renombrar ${projectEntryLabel(entry)}`} value={renaming.value} maxLength={240} disabled={locked}
            onChange={event => updateRename({ id: entry.id, value: event.target.value })} onBlur={() => void commitRename()}
            onKeyDown={event => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") { event.preventDefault(); void commitRename(true); }
              else if (event.key === "Escape" && !renamePending.current) { event.preventDefault(); finishRename(entry.id); setError(""); }
            }} />
        </div>}
        <button className="project-tree-options" aria-label={`Opciones de ${entry.name}`} aria-haspopup="menu" disabled={locked} onClick={event => { const r = event.currentTarget.getBoundingClientRect(); setSelected(entry.id); setMenu({ id: entry.id, x: r.left, y: r.bottom }); }}>⋯</button>
        {dropTarget && dropTarget.position !== "inside" && index === indicatorIndex && <span aria-hidden="true" className={`project-tree-insertion ${dropTarget.position}`} style={{ left: visible[dropIndex].depth * 14 }} />}
      </div>)}
      {!entries.length && <p className="explorer-empty">Crea tu primera carpeta, tabla, documento o script con ＋.</p>}
    </div>
    <div className="explorer-drop-status" role="status" aria-live="polite">{dropDescription}</div>
    <div className="project-explorer-tools"><button disabled={disabled} onClick={onFunctions}>ƒ Funciones del proyecto</button><span>{project.calculation?.running ? "Calculando…" : project.calculation?.paused ? "Cálculo en pausa" : project.tables.some(t => (t.document.pendingCells ?? 0) > 0) ? "Cálculo pendiente" : "Resultados al día"}</span></div>
    {menu && createPortal(<div ref={menuRef} className="project-explorer-menu" role="menu" aria-label={menuEntry ? `Opciones de ${menuEntry.name}` : "Crear en el proyecto"} style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - 270)), top: Math.max(8, Math.min(menu.y, window.innerHeight - 340)) }} onKeyDown={event => {
      if (event.key === "Escape") { setMenu(null); if (selected) focusItem(selected); }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")]; const index = buttons.indexOf(document.activeElement as HTMLButtonElement); buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus(); }
    }}>
      <span>{menuEntry?.name ?? (parentId ? path(parentId) : project.name)}</span>
      {!menuEntry && <><button role="menuitem" disabled={locked} onClick={() => startDialog("create", undefined)}>Nueva carpeta</button>
        {(["table", "markdown", "notebook", "script", "canvas"] as const).map(kind => <button role="menuitem" disabled={locked} key={kind} onClick={() => { setMenu(null); onCreate(kind, parentId); }}>{kind === "canvas" ? "Nuevo lienzo" : kind === "table" ? "Nueva tabla" : kind === "markdown" ? "Nuevo documento" : kind === "notebook" ? "Nuevo cuaderno Python" : "Nuevo script"}</button>)}
        <hr />{(["table", "markdown", "notebook", "script"] as const).map(kind => <button role="menuitem" disabled={locked} key={kind} onClick={() => { setMenu(null); onImport(kind, parentId); }}>{kind === "table" ? "Importar CSV…" : kind === "markdown" ? "Importar Markdown…" : kind === "notebook" ? "Importar .ipynb…" : "Importar .py…"}</button>)}</>}
      {menuEntry && <><button role="menuitem" disabled={locked} onClick={() => startDialog("move", menuEntry)}>Mover a…</button><button role="menuitem" disabled={locked} onClick={() => { if (menuEntry.kind === "folder") startDialog("rename", menuEntry); else { setMenu(null); onRename({ kind: menuEntry.kind, id: menuEntry.id }); } }}>Renombrar</button>
        {menuEntry.kind !== "folder" && menuEntry.kind !== "canvas" && <button role="menuitem" disabled={locked} onClick={() => { setMenu(null); onExport({ kind: menuEntry.kind as Exclude<ProjectEntryKind, "folder">, id: menuEntry.id }); }}>Exportar {menuEntry.kind === "table" ? "CSV" : menuEntry.kind === "markdown" ? "Markdown" : menuEntry.kind === "notebook" ? ".ipynb" : ".py"}…</button>}
        {menuEntry.kind === "canvas" && <button role="menuitem" disabled={locked} onClick={() => { setMenu(null); void run({kind:"duplicateCanvas",canvasId:menuEntry.id}); }}>Duplicar lienzo</button>}
        {menuEntry.kind === "table" && <button role="menuitem" disabled={locked} onClick={() => { setMenu(null); onDuplicate(menuEntry.id); }}>Duplicar tabla</button>}
        {menuEntry.kind === "folder" ? <button role="menuitem" disabled={locked} onClick={() => { setMenu(null); void run({ kind: "removeFolder", folderId: menuEntry.id }).then(next => { if (next) setSelected(menuEntry.parentId); }); }}>Quitar carpeta y conservar contenido</button>
          : <button role="menuitem" disabled={locked} onClick={() => { setMenu(null); onDelete({ kind: menuEntry.kind as Exclude<ProjectEntryKind, "folder">, id: menuEntry.id }); }}>Eliminar elemento…</button>}</>}
    </div>, treeRef.current?.closest(".product-shell") ?? document.body)}
  </div>;
}
