// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { flushCellEdits } from "./CsvGrid";
import { applyExternalMarkdown } from "./markdownPending";
import { handleBridgeRequest, type BridgeContext } from "./mcpBridge";
import { SaveCoordinator } from "./saveCoordinator";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./CsvGrid", () => ({ flushCellEdits: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./markdownPending", () => ({ applyExternalMarkdown: vi.fn().mockResolvedValue(undefined) }));
const notice = { requestId: "unique-request-0001", projectId: 1 };
let context: BridgeContext;
beforeEach(() => {
  vi.clearAllMocks();
  context = { saves: new SaveCoordinator(), available: () => true, lock: vi.fn(), flush: vi.fn().mockResolvedValue(undefined), update: vi.fn(), report: vi.fn() };
  vi.mocked(invoke).mockImplementation(async command => command === "mcp_execute_request" ? {
    result: { applied: true, saved: true }, project: { projectId: 1, revision: "new" }, note: { id: "note", content: "# Agent" },
  } : undefined);
});
describe("live MCP coordination", () => {
  it("waits for an existing save and drafts, publishes edits, then acknowledges", async () => {
    let finish!: () => void;
    const saving = context.saves.run("project:1", () => new Promise<void>(resolve => { finish = resolve; }));
    await Promise.resolve();
    const operation = handleBridgeRequest(notice, context);
    await Promise.resolve();
    expect(flushCellEdits).toHaveBeenCalled();
    expect(context.lock).toHaveBeenCalledWith(1,true);
    expect(invoke).not.toHaveBeenCalled();
    finish(); await saving; await operation;
    expect(context.flush).toHaveBeenCalledWith("project:1");
    expect(context.update).toHaveBeenCalledWith({ projectId: 1, revision: "new" });
    expect(applyExternalMarkdown).toHaveBeenCalledWith(1,"note","# Agent");
    expect(invoke).toHaveBeenLastCalledWith("mcp_complete_request", { requestId: notice.requestId, error: null });
    expect(context.lock).toHaveBeenLastCalledWith(1,false);
    context.saves.dispose();
  });
  it("does not execute an edit when a user draft fails to synchronize", async () => {
    vi.mocked(context.flush).mockRejectedValueOnce(new Error("stale user draft"));
    await handleBridgeRequest(notice,context);
    expect(invoke).not.toHaveBeenCalledWith("mcp_execute_request", expect.anything());
    expect(invoke).toHaveBeenCalledWith("mcp_complete_request", { requestId: notice.requestId, error: "Error: stale user draft" });
    expect(context.lock).toHaveBeenLastCalledWith(1,false);
    context.saves.dispose();
  });
  it("keeps applied content visible and reports a failed disk save", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ result: { applied: true, saved: false, saveError: "Disk full" }, project: { projectId: 1, dirty: true }, note: null });
    await handleBridgeRequest(notice,context);
    expect(context.update).toHaveBeenCalledWith({ projectId: 1, dirty: true });
    expect(context.report).toHaveBeenCalledWith(expect.stringContaining("Disk full"));
    expect(invoke).toHaveBeenLastCalledWith("mcp_complete_request", { requestId: notice.requestId, error: null });
    context.saves.dispose();
  });
  it("reports UI failure separately after the backend already applied the edit", async () => {
    vi.mocked(applyExternalMarkdown).mockRejectedValueOnce(new Error("Editor unavailable"));
    await handleBridgeRequest(notice,context);
    expect(context.update).toHaveBeenCalled();
    expect(invoke).toHaveBeenLastCalledWith("mcp_complete_request", { requestId: notice.requestId, error: "Error: Editor unavailable" });
    context.saves.dispose();
  });
  it("rejects work while closing without unlocking someone else's operation", async () => {
    context.available = () => false;
    await handleBridgeRequest(notice,context);
    expect(context.lock).not.toHaveBeenCalled();
    expect(flushCellEdits).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(1);
    context.saves.dispose();
  });
});
