// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "./App";
import * as ipc from "./ipc";
import { save } from "@tauri-apps/plugin-dialog";
import type { ProjectSummary } from "./types";
import { newNode } from "./canvasModel";
const nativeWindow = vi.hoisted(() => ({
  isFullscreen: vi.fn<() => Promise<boolean>>(),
  setSimpleFullscreen: vi.fn<(enabled: boolean) => Promise<void>>(),
}));
vi.mock("@tauri-apps/api/event",()=>({listen:vi.fn().mockResolvedValue(()=>{})}));
vi.mock("@tauri-apps/api/core", async importOriginal => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  isTauri: () => true,
}));
vi.mock("@tauri-apps/api/window",()=>({getCurrentWindow:()=>({
  onCloseRequested:vi.fn().mockResolvedValue(()=>{}),
  ...nativeWindow,
})}));
vi.mock("@tauri-apps/plugin-dialog",()=>({ask:vi.fn(),open:vi.fn(),save:vi.fn()}));
vi.mock("./ipc");
vi.mock("./CsvWorkspace",()=>({default:()=>null}));
let canvas:ProjectSummary;
beforeEach(()=>{vi.clearAllMocks(); vi.mocked(ipc.getPythonJobs).mockResolvedValue([]);localStorage.clear();canvas={projectId:9,persistentId:"standalone",standaloneCanvas:true,name:"Untitled canvas",path:null,dirty:true,revision:"0",tables:[],scripts:[],canvases:[{id:"canvas",name:"Untitled canvas",revision:0,content:{nodes:[],edges:[]}}]};vi.mocked(ipc.getWorkspaceSummary).mockResolvedValue({documents:[],projects:[]});vi.mocked(ipc.getRecentFiles).mockResolvedValue([]);vi.mocked(ipc.recoveryAvailable).mockResolvedValue(false);vi.mocked(ipc.newStandaloneCanvas).mockResolvedValue(canvas);vi.mocked(ipc.saveProject).mockImplementation(async(_,path)=>({...canvas,path,dirty:false}));});
afterEach(cleanup);
it("creates an independent canvas from Home and saves it with its own extension",async()=>{render(<App/>);const button=await screen.findByRole("button",{name:/New canvas/});await waitFor(()=>expect(button.hasAttribute("disabled")).toBe(false));fireEvent.click(button);expect(await screen.findByRole("application",{name:"Lienzo Untitled canvas"})).toBeTruthy();expect(screen.queryByLabelText("Elementos del proyecto")).toBeNull();expect(screen.queryByText("↗ Vincular")).toBeNull();vi.mocked(save).mockResolvedValue("/tmp/idea");fireEvent.keyDown(window,{key:"s",ctrlKey:true});await waitFor(()=>expect(ipc.saveProject).toHaveBeenCalledWith(9,"/tmp/idea.tlcanvas"));expect(save).toHaveBeenCalledWith(expect.objectContaining({filters:[{name:"Tablune canvas",extensions:["tlcanvas"]}]}));});
it("routes standalone canvas files through the canvas workspace",async()=>{vi.mocked(ipc.getRecentFiles).mockResolvedValue([{path:"/tmp/idea.tlcanvas",kind:"canvas"}]);vi.mocked(ipc.openProject).mockResolvedValue({...canvas,path:"/tmp/idea.tlcanvas",dirty:false});render(<App/>);fireEvent.click(await screen.findByText("idea.tlcanvas",{exact:true}));expect(await screen.findByRole("application",{name:"Lienzo Untitled canvas"})).toBeTruthy();expect(ipc.openSession).not.toHaveBeenCalled();});

it.each([
  { filename: "idea.tlcanvas", standaloneCanvas: true, alreadyFullscreen: false },
  { filename: "idea.tablune", standaloneCanvas: false, alreadyFullscreen: true },
])("presents the active canvas in $filename without changing its editor view", async ({ filename, standaloneCanvas, alreadyFullscreen }) => {
  const dialogMethods = {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; },
  };
  let releaseNativeEntry!: () => void;
  const nativeEntry = new Promise<void>(resolve => { releaseNativeEntry = resolve; });
  nativeWindow.isFullscreen.mockResolvedValue(alreadyFullscreen);
  nativeWindow.setSimpleFullscreen.mockImplementation(enabled => enabled ? nativeEntry : Promise.resolve());
  Object.assign(HTMLDialogElement.prototype, dialogMethods);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
  try {
    const path = `/tmp/${filename}`;
    const node = { ...newNode("rounded", { x: -200, y: 100 }), text: "Objetivo" };
    const doc = { ...canvas.canvases![0], name: "Mapa", content: { nodes: [node], edges: [] } };
    const project = { ...canvas, standaloneCanvas, path, dirty: false, canvases: [doc] };
    const viewKey = `tablune.canvas.${project.persistentId}.${doc.id}`;
    const view = { x: -110, y: 70, zoom: .63, grid: true, snap: true };
    localStorage.setItem(viewKey, JSON.stringify(view));
    vi.mocked(ipc.getRecentFiles).mockResolvedValue([{ path, kind: standaloneCanvas ? "canvas" : "project" }]);
    vi.mocked(ipc.openProject).mockResolvedValue(project);
    vi.mocked(ipc.getPythonStatus).mockResolvedValue({ available: false, path: null, version: null, error: null });

    render(<App />);
    fireEvent.click(await screen.findByText(filename, { exact: true }));
    const editor = await screen.findByRole("application", { name: "Lienzo Mapa" });
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.click(screen.getByRole("button", { name: "Presentar" }));
    const modal = await screen.findByRole("dialog", { name: "Presentación de Mapa" });
    const scene = within(modal).getByRole("img", { name: "Mapa" });
    const stage = scene.parentElement!;
    const fitted = scene.getAttribute("viewBox");
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 800, height: 500 } as DOMRect);
    expect(within(modal).getByText("Objetivo")).toBeTruthy();
    expect(within(modal).queryByRole("button", { name: "Objetivo" })).toBeNull();
    await waitFor(() => expect(nativeWindow.isFullscreen).toHaveBeenCalled());
    if (!alreadyFullscreen) await waitFor(() => expect(nativeWindow.setSimpleFullscreen).toHaveBeenCalledWith(true));

    fireEvent.click(within(modal).getByRole("button", { name: "Acercar" }));
    expect(scene.getAttribute("viewBox")).not.toEqual(fitted);
    fireEvent.click(within(modal).getByRole("button", { name: "Ver todo" }));
    expect(scene.getAttribute("viewBox")).toEqual(fitted);

    const laser = within(modal).getByRole("button", { name: "Láser" });
    fireEvent.keyDown(stage, { key: "l" });
    expect(laser.getAttribute("aria-pressed")).toBe("true");
    const pointer = (type: string, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
      Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: "mouse" } });
      fireEvent(stage, event);
    };
    pointer("pointermove", 20, 30);
    const overlay = modal.querySelector(".canvas-presentation-laser")!;
    expect(overlay.querySelector("circle")?.getAttribute("visibility")).toBe("visible");
    expect(overlay.querySelector("line")).toBeNull();
    pointer("pointerdown", 20, 30);
    pointer("pointermove", 70, 32);
    const segment = overlay.querySelector("line")!;
    expect(segment.getAttribute("x2")).toBe("70");
    pointer("pointerup", 70, 32);
    pointer("pointermove", 90, 55);
    expect(overlay.querySelectorAll("line")).toHaveLength(1);
    fireEvent.animationEnd(segment);
    expect(overlay.querySelector("line")).toBeNull();

    fireEvent.keyDown(stage, { key: "s", ctrlKey: true });
    fireEvent.keyDown(stage, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Presentación de Mapa" })).toBeNull();
    expect(screen.getByRole("application", { name: "Lienzo Mapa" })).toBe(editor);
    expect(JSON.parse(localStorage.getItem(viewKey)!)).toEqual(view);
    expect(ipc.projectAction).not.toHaveBeenCalled();
    expect(ipc.saveProject).not.toHaveBeenCalled();

    releaseNativeEntry();
    if (alreadyFullscreen) expect(nativeWindow.setSimpleFullscreen).not.toHaveBeenCalled();
    else await waitFor(() => expect(nativeWindow.setSimpleFullscreen.mock.calls).toEqual([[true], [false]]));
  } finally {
    releaseNativeEntry();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  }
});
