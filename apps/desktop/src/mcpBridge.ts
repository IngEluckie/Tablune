import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { flushCellEdits } from "./CsvGrid";
import { applyExternalMarkdown } from "./markdownPending";
import type { ProjectSummary, MarkdownDocument } from "./types";
import type { SaveCoordinator } from "./saveCoordinator";

export interface BridgeNotice { requestId: string; projectId: number | null }
export interface BridgeExecution {
  result: Record<string, unknown>;
  project: ProjectSummary | null;
  note: MarkdownDocument | null;
}
export interface BridgeContext {
  saves: SaveCoordinator;
  available: () => boolean;
  lock: (projectId: number | null, locked: boolean) => void;
  flush: (targetId?: string) => Promise<void>;
  update: (project: ProjectSummary) => void;
  report: (error: unknown) => void;
}

export async function handleBridgeRequest(notice: BridgeNotice, context: BridgeContext) {
  let locked = false;
  let failure: string | null = null;
  try {
    if (!context.available()) throw new Error("Tablune is busy or closing; try again when it is ready");
    // Capture active input before React disables its editor.
    const cells = flushCellEdits();
    context.lock(notice.projectId, true);
    locked = true;
    context.saves.pause();
    await cells;
    await context.saves.wait();
    const targetId = notice.projectId === null ? undefined : `project:${notice.projectId}`;
    await context.flush(targetId);
    const execution = await invoke<BridgeExecution>("mcp_execute_request", { requestId: notice.requestId });
    if (execution.project) context.update(execution.project);
    if (execution.note && notice.projectId !== null) {
      await applyExternalMarkdown(notice.projectId, execution.note.id, execution.note.content);
    }
    if (execution.result.saveError) context.report(`El cambio del MCP está en memoria, pero no se pudo guardar: ${execution.result.saveError}`);
    // Let React publish the new revision before acknowledging the UI update.
    await new Promise(resolve => setTimeout(resolve, 0));
  } catch (error) {
    failure = String(error);
    context.report(error);
  } finally {
    try { await invoke("mcp_complete_request", { requestId: notice.requestId, error: failure }); }
    catch (error) { context.report(error); }
    if (locked) { context.saves.resume(); context.lock(notice.projectId, false); }
  }
}

export function listenToBridge(context: () => BridgeContext) {
  let chain = Promise.resolve();
  return listen<BridgeNotice>("tablune-mcp-request", event => {
    chain = chain.catch(() => {}).then(() => handleBridgeRequest(event.payload, context()));
  });
}
