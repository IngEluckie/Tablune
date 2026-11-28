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
  const measure = HTMLElement.prototype.getBoundingClientRect;
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("canvas-presentation-stage") ? new DOMRect(0, 0, 800, 500) : measure.call(this);
  });
  const context = { setTransform: vi.fn(), clearRect: vi.fn(), stroke: vi.fn(), globalAlpha: 1 };
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  class TestPath {
    moveTo = vi.fn();
    lineTo = vi.fn();
  }
  vi.stubGlobal("Path2D", TestPath);
  let nextFrame = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  function drawAt(time: number) {
    const pending = [...frames.values()];
    frames.clear();
    for (const draw of pending) draw(time);
  }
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
    expect(within(modal).getByText("Objetivo")).toBeTruthy();
    expect(within(modal).queryByRole("button", { name: "Objetivo" })).toBeNull();
    await waitFor(() => expect(nativeWindow.isFullscreen).toHaveBeenCalled());
    if (!alreadyFullscreen) await waitFor(() => expect(nativeWindow.setSimpleFullscreen).toHaveBeenCalledWith(true));

    fireEvent.click(within(modal).getByRole("button", { name: "Acercar" }));
    expect(scene.getAttribute("viewBox")).not.toEqual(fitted);
    const fit = within(modal).getByRole("button", { name: "Ver todo" });
    fireEvent.click(fit);
    expect(scene.getAttribute("viewBox")).toEqual(fitted);

    const laser = within(modal).getByRole("button", { name: "Láser" });
    fireEvent.keyDown(stage, { key: "l" });
    expect(laser.getAttribute("aria-pressed")).toBe("true");

    const frame = () => scene.getAttribute("viewBox")!.split(" ").map(Number);
    const fittedFrame = frame();
    fireEvent.wheel(stage, { deltaX: 35, deltaY: 50, cancelable: true });
    expect(frame()[0]).toBeGreaterThan(fittedFrame[0]);
    expect(frame()[1]).toBeGreaterThan(fittedFrame[1]);
    fireEvent.click(fit);

    const focus = { x: 250, y: 180 };
    const worldAtFocus = () => {
      const [x, y, width, height] = frame();
      return [x + focus.x / 800 * width, y + focus.y / 500 * height];
    };
    const world = worldAtFocus();
    fireEvent.wheel(stage, { ctrlKey: true, deltaY: -120, clientX: focus.x, clientY: focus.y });
    expect(frame()[2]).toBeLessThan(fittedFrame[2]);
    expect(worldAtFocus()[0]).toBeCloseTo(world[0]);
    expect(worldAtFocus()[1]).toBeCloseTo(world[1]);
    fireEvent.wheel(stage, { ctrlKey: true, deltaY: 200, clientX: focus.x, clientY: focus.y });
    expect(frame()[2]).toBeGreaterThan(fittedFrame[2]);
    fireEvent.click(fit);

    const pinch = (type: string, scale: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, { scale: { value: scale }, clientX: { value: focus.x }, clientY: { value: focus.y } });
      fireEvent(stage, event);
      expect(event.defaultPrevented).toBe(true);
    };
    pinch("gesturestart", 1);
    pinch("gesturechange", .8);
    expect(frame()[2]).toBeCloseTo(fittedFrame[2] / .8);
    fireEvent.wheel(stage, { ctrlKey: true, deltaY: -200 });
    expect(frame()[2]).toBeCloseTo(fittedFrame[2] / .8);
    pinch("gesturechange", 1.5);
    expect(frame()[2]).toBeCloseTo(fittedFrame[2] / 1.5);
    pinch("gestureend", 1.5);
    fireEvent.click(fit);

    const pointer = (type: string, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
      Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: "mouse" } });
      fireEvent(stage, event);
    };
    pointer("pointermove", 20, 30);
    expect(frames.size).toBe(0);
    pointer("pointerdown", 20, 30);
    pointer("pointermove", 50, 31);
    pointer("pointermove", 70, 32);
    expect(frames.size).toBe(1);
    expect(context.stroke).not.toHaveBeenCalled();
    pointer("pointerup", 70, 32);
    pointer("pointermove", 90, 55);
    drawAt(10);
    expect(context.stroke).toHaveBeenCalledTimes(1);
    const stroke = context.stroke.mock.calls[0][0] as TestPath;
    expect(stroke.lineTo.mock.calls).toEqual([[50, 31], [70, 32]]);
    drawAt(760);
    expect(context.globalAlpha).toBeCloseTo(.425);
    drawAt(1510);
    expect(context.stroke).toHaveBeenCalledTimes(2);
    expect(frames.size).toBe(0);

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
    bounds.mockRestore();
    getContext.mockRestore();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  }
});
