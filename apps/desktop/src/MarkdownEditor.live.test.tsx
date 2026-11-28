// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import MarkdownEditor from "./MarkdownEditor";
import { applyExternalMarkdown, flushMarkdownEditors } from "./markdownPending";
import { useActiveEditorHistory } from "./editorHistory";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
afterEach(cleanup);
it("shows exact remote Markdown without echoing a draft and supports undo", async () => {
  const original = "---\ntitle: Original\n---\n\n# User content\n";
  const next = "---\ntitle: MCP\n---\n\n# México 🦀\n";
  const onChange = vi.fn();
  render(<MarkdownEditor projectId={1} documentId="note" value={original} onChange={onChange}
    onError={vi.fn()} onSave={vi.fn()} linkTargets={[]} onOpenLink={vi.fn()} />);
  const source = screen.getByRole("textbox", { name: "Markdown source" });
  const history = renderHook(() => useActiveEditorHistory("project:1", "markdown:1:note"));
  fireEvent.focus(source);
  await act(async () => { await applyExternalMarkdown(1,"note",next); await flushMarkdownEditors("project:1"); });
  expect(source.textContent).toContain("México 🦀");
  expect(onChange).not.toHaveBeenCalled();
  expect(history.result.current?.canUndo).toBe(true);
  act(() => history.result.current?.undo());
  expect(onChange).toHaveBeenLastCalledWith(original);
  expect(source.textContent).toContain("User content");
});
