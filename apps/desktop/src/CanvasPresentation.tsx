import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { bounds, type CanvasContent, type Point } from "./canvasModel";
import { EdgeDrawing, NodeDrawing, type Target } from "./CanvasScene";

interface Props {
  name: string;
  content: CanvasContent;
  images: Record<string, string>;
  targets: Target[];
  onExit: () => void;
  onError: (error: unknown) => void;
}

interface Camera extends Point { zoom: number }
interface Gesture {
  id: number;
  mode: "pan" | "laser";
  point: Point | null;
}

const initialCamera: Camera = { x: 0, y: 0, zoom: 1 };
const svgNamespace = "http://www.w3.org/2000/svg";

// A dialog can be closed or reopened while IPC for its fullscreen change is in flight.
let fullscreenTransition = Promise.resolve();

function usePresentationFullscreen(onError: Props["onError"]) {
  useEffect(() => {
    if (!isTauri()) return;
    const appWindow = getCurrentWindow();
    let open = true;
    let restoreWindow = false;
    fullscreenTransition = fullscreenTransition.then(async () => {
      if (!open) return;
      const alreadyFullscreen = await appWindow.isFullscreen();
      if (alreadyFullscreen || !open) return;
      // On macOS keep the window on the same Space, including when it is being shared.
      await appWindow.setSimpleFullscreen(true);
      restoreWindow = true;
    }).catch(onError);
    return () => {
      open = false;
      fullscreenTransition = fullscreenTransition.then(async () => {
        if (restoreWindow) await appWindow.setSimpleFullscreen(false);
      }).catch(onError);
    };
  }, [onError]);
}

export default function CanvasPresentation({ name, content, images, targets, onExit, onError }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const dot = useRef<SVGCircleElement>(null);
  const trail = useRef<SVGGElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState(initialCamera);
  const [laser, setLaser] = useState(false);
  const [panning, setPanning] = useState(false);
  const markerPrefix = `presentation-${useId()}`;

  useLayoutEffect(() => {
    const modal = dialog.current!;
    const viewport = stage.current!;
    const marks = trail.current!;
    modal.showModal();
    viewport.focus({ preventScroll: true });
    const measure = () => {
      const { width, height } = viewport.getBoundingClientRect();
      setSize({ width, height });
      marks.replaceChildren();
      if (gesture.current?.mode === "laser") gesture.current.point = null;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => {
      observer.disconnect();
      modal.close();
    };
  }, []);
  usePresentationFullscreen(onError);

  const box = useMemo(() => bounds(content), [content]);
  const width = size.width || box.width;
  const height = size.height || box.height;
  const fitScale = Math.min(width / box.width, height / box.height);
  const maxZoom = Math.max(16, 4 / fitScale);
  const scale = fitScale * camera.zoom;
  const frameWidth = width / scale;
  const frameHeight = height / scale;
  const center = constrain(camera);
  const frameX = box.x + (box.width - frameWidth) / 2 + center.x;
  const frameY = box.y + (box.height - frameHeight) / 2 + center.y;
  const scene = useMemo(() => <>
    {content.edges.map(edge => <EdgeDrawing key={edge.id} content={content} edge={edge} idPrefix={markerPrefix} />)}
    {content.nodes.map(node => <NodeDrawing key={node.id} node={node} images={images} targets={targets} />)}
  </>, [content, images, markerPrefix, targets]);

  function constrain(view: Camera): Camera {
    const viewScale = fitScale * view.zoom;
    const maxX = Math.max(0, (box.width - width / viewScale) / 2);
    const maxY = Math.max(0, (box.height - height / viewScale) / 2);
    return { zoom: view.zoom, x: Math.max(-maxX, Math.min(maxX, view.x)), y: Math.max(-maxY, Math.min(maxY, view.y)) };
  }

  function pan(dx: number, dy: number) {
    setCamera(view => {
      const from = constrain(view);
      const viewScale = fitScale * view.zoom;
      return constrain({ zoom: view.zoom, x: from.x + dx / viewScale, y: from.y + dy / viewScale });
    });
  }

  function clearTrail() {
    trail.current?.replaceChildren();
    if (gesture.current?.mode === "laser") gesture.current.point = null;
  }

  function zoom(factor: number) {
    clearTrail();
    setCamera(view => constrain({ ...constrain(view), zoom: Math.min(maxZoom, Math.max(1, view.zoom * factor)) }));
  }

  function fit() {
    clearTrail();
    setCamera(initialCamera);
  }

  function hideDot() {
    dot.current?.setAttribute("visibility", "hidden");
  }

  function finishGesture(id: number) {
    const current = gesture.current;
    if (current?.id !== id) return;
    gesture.current = null;
    if (current.mode === "pan") setPanning(false);
    if (stage.current?.hasPointerCapture?.(id)) stage.current.releasePointerCapture(id);
  }

  function toggleLaser() {
    if (gesture.current) finishGesture(gesture.current.id);
    hideDot();
    clearTrail();
    setLaser(active => !active);
  }

  function movePointer(event: PointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (current && current.id !== event.pointerId) return;
    if (current?.mode === "pan" && current.point) {
      pan(current.point.x - event.clientX, current.point.y - event.clientY);
      current.point = { x: event.clientX, y: event.clientY };
      return;
    }
    if (!laser || (event.pointerType === "touch" && !current)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    if (point.x < 0 || point.y < 0 || point.x >= rect.width || point.y >= rect.height) {
      hideDot();
      if (current) current.point = null;
      return;
    }
    dot.current?.setAttribute("cx", String(point.x));
    dot.current?.setAttribute("cy", String(point.y));
    dot.current?.setAttribute("visibility", "visible");
    if (!current) return;
    const previous = current.point;
    current.point = point;
    if (!previous || (previous.x === point.x && previous.y === point.y)) return;
    const line = document.createElementNS(svgNamespace, "line");
    line.setAttribute("x1", String(previous.x));
    line.setAttribute("y1", String(previous.y));
    line.setAttribute("x2", String(point.x));
    line.setAttribute("y2", String(point.y));
    line.addEventListener("animationend", () => line.remove(), { once: true });
    trail.current?.append(line);
  }

  function startGesture(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || gesture.current || (!laser && camera.zoom === 1)) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    gesture.current = laser ? { id: event.pointerId, mode: "laser", point: null }
      : { id: event.pointerId, mode: "pan", point: { x: event.clientX, y: event.clientY } };
    if (laser) movePointer(event);
    else setPanning(true);
  }

  function releasePointer(event: PointerEvent<HTMLDivElement>) {
    if (gesture.current?.id !== event.pointerId) return;
    finishGesture(event.pointerId);
    if (event.pointerType === "touch" || event.type === "pointercancel") hideDot();
  }

  function handleKey(event: KeyboardEvent<HTMLDialogElement>) {
    event.stopPropagation();
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    switch (event.key) {
      case "Escape": onExit(); break;
      case "L":
      case "l": if (!event.repeat) toggleLaser(); break;
      case "+":
      case "=": zoom(1.25); break;
      case "-": zoom(1 / 1.25); break;
      case "0": fit(); break;
      case "ArrowLeft": clearTrail(); pan(-64, 0); break;
      case "ArrowRight": clearTrail(); pan(64, 0); break;
      case "ArrowUp": clearTrail(); pan(0, -64); break;
      case "ArrowDown": clearTrail(); pan(0, 64); break;
      default: return;
    }
    event.preventDefault();
  }

  return <dialog
    ref={dialog}
    className="canvas-presentation"
    aria-label={`Presentación de ${name}`}
    onKeyDown={handleKey}
    onCancel={event => { event.preventDefault(); onExit(); }}
  >
    <div
      ref={stage}
      className="canvas-presentation-stage"
      data-tool={laser ? "laser" : panning ? "panning" : camera.zoom > 1 ? "pan" : undefined}
      tabIndex={-1}
      onPointerDown={startGesture}
      onPointerEnter={movePointer}
      onPointerMove={movePointer}
      onPointerLeave={event => {
        if (gesture.current && gesture.current.id !== event.pointerId) return;
        hideDot();
        if (gesture.current?.mode === "laser") gesture.current.point = null;
      }}
      onPointerUp={releasePointer}
      onPointerCancel={releasePointer}
      onLostPointerCapture={releasePointer}
    >
      <svg className="canvas-presentation-scene" role="img" aria-label={name} viewBox={`${frameX} ${frameY} ${frameWidth} ${frameHeight}`}>
        {scene}
      </svg>
      {content.nodes.length === 0 && <p className="canvas-presentation-empty">Lienzo vacío</p>}
      <svg className="canvas-presentation-laser" aria-hidden="true">
        <g ref={trail} />
        <circle ref={dot} r="4" visibility="hidden" />
      </svg>
    </div>
    <footer className="canvas-presentation-controls" role="group" aria-label="Controles de presentación">
      <div className="canvas-presentation-zoom" role="group" aria-label="Zoom">
        <button type="button" aria-label="Alejar" aria-disabled={camera.zoom === 1} onClick={() => zoom(1 / 1.25)}>−</button>
        <output aria-label="Zoom respecto al encuadre inicial">{Math.round(camera.zoom * 100)}%</output>
        <button type="button" aria-label="Acercar" aria-disabled={camera.zoom === maxZoom} onClick={() => zoom(1.25)}>+</button>
      </div>
      <button type="button" aria-keyshortcuts="0" onClick={fit}>Ver todo</button>
      <button type="button" aria-pressed={laser} aria-keyshortcuts="L" onClick={toggleLaser}>
        <span className="canvas-presentation-laser-icon" aria-hidden="true" /> Láser <kbd aria-hidden="true">L</kbd>
      </button>
      <button type="button" aria-keyshortcuts="Escape" onClick={onExit}>Salir <kbd aria-hidden="true">Esc</kbd></button>
    </footer>
  </dialog>;
}
