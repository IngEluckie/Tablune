import { useEffect, useSyncExternalStore } from "react";
import { useActiveEditorHistory, type EditorHistory } from "./editorHistory";
import type { SaveCoordinator, SaveStatus } from "./saveCoordinator";

function AutosaveIcon({ enabled }: { enabled: boolean }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 4v5h-5M4 20v-5h5M5.6 7a8 8 0 0 1 13-1.4L20 9M4 15l1.4 3.4A8 8 0 0 0 18.4 17" />{!enabled && <path d="m3 3 18 18" />}</svg>;
}

function SaveStateIcon({ state }: { state: SaveStatus["state"] }) {
  return <svg className={state === "saving" ? "save-icon-saving" : undefined} viewBox="0 0 24 24" aria-hidden="true">
    {state === "saved" && <><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></>}
    {state === "pending" && <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>}
    {state === "saving" && <path d="M21 12a9 9 0 1 1-9-9" />}
    {state === "location" && <><path d="M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 1 1 14 0Z" /><circle cx="12" cy="10" r="2" /></>}
    {state === "error" && <><path d="m12 3 10 18H2L12 3ZM12 9v5m0 3h.01" /></>}
  </svg>;
}

export function HistoryButtons({ history }: { history?: Pick<EditorHistory, "canUndo" | "canRedo" | "disabled" | "undo" | "redo"> }) {
  return <span className="history-actions">
    <button type="button" aria-label="Undo" title="Deshacer (Ctrl/Cmd+Z)" disabled={!history?.canUndo || history.disabled} onMouseDown={e => e.preventDefault()} onClick={() => history?.undo()}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5 4 10l5 5M4 10h10a6 6 0 0 1 0 12" transform="translate(0 -2)" /></svg>
    </button>
    <button type="button" aria-label="Redo" title="Rehacer (Ctrl/Cmd+Shift+Z · Ctrl+Y)" disabled={!history?.canRedo || history.disabled} onMouseDown={e => e.preventDefault()} onClick={() => history?.redo()}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5 5 5-5 5m5-5H10a6 6 0 0 0 0 12" transform="translate(0 -2)" /></svg>
    </button>
  </span>;
}

export default function DocumentActions({ coordinator, targetId, editorId, disabled }: { coordinator: SaveCoordinator; targetId: string; editorId?: string; disabled?: boolean }) {
  useSyncExternalStore(coordinator.subscribe, coordinator.getSnapshot);
  const history = useActiveEditorHistory(targetId, editorId);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || disabled || history?.disabled || !(event.ctrlKey || event.metaKey)) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable=true]")) return;
      const key = event.key.toLowerCase();
      if (key !== "z" && key !== "y") return;
      const redo = key === "y" || event.shiftKey;
      if (!history || !(redo ? history.canRedo : history.canUndo)) return;
      event.preventDefault();
      if (redo) history.redo(); else history.undo();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [history, disabled]);
  const status = coordinator.status(targetId);
  if (!status) return null;
  const label = { saved: "Guardado", pending: "Cambios pendientes", saving: "Guardando…", location: "Pendiente de ubicación", error: "Error al guardar" }[status.state];
  const description = status.error ? `${label}: ${status.error}` : status.state === "location" ? `${label}. Elige una ubicación con Guardar. La recuperación local sigue disponible.` : label;
  return <div className="document-actions" role="toolbar" aria-label="Guardado e historial">
    <HistoryButtons history={history && { ...history, disabled: disabled || history.disabled }} />
    <span className="toolbar-divider" />
    <button type="button" className="autosave-control document-action-icon" role="switch" aria-label="Autoguardado" aria-checked={status.enabled} disabled={disabled}
      title={`Autoguardado ${status.enabled ? "activado" : "desactivado"}. Clic para ${status.enabled ? "desactivar" : "activar"}. Se aplica al archivo completo, incluidos todos los documentos del proyecto.`}
      onClick={() => coordinator.setEnabled(targetId, !status.enabled)}><AutosaveIcon enabled={status.enabled} /></button>
    <span className={`save-status save-status-${status.state}`} role="status" aria-label={label} title={description} tabIndex={0}>
      <SaveStateIcon state={status.state} /><span className="visually-hidden">{label}</span>
    </span>
    {status.state === "error" && <button type="button" className="document-action-icon" aria-label="Reintentar guardado" disabled={disabled} title={`Reintentar guardado. ${status.error ?? ""}`} onClick={() => coordinator.retry(targetId)}><AutosaveIcon enabled /></button>}
  </div>;
}
