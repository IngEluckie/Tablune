import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { bounds, type CanvasContent, type Point } from "./canvasModel";
import { createCanvasLaser } from "./canvasLaser";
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
const minimumZoom = .25;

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
  const trail = useRef<HTMLCanvasElement>(null);
  const touchDot = useRef<HTMLSpanElement>(null);
  const laserRenderer = useRef<ReturnType<typeof createCanvasLaser>>(null);
  const stageRect = useRef<DOMRect | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState(initialCamera);
  const [laser, setLaser] = useState(false);
  const [panning, setPanning] = useState(false);
  const markerPrefix = `presentation-${useId()}`;

  useLayoutEffect(() => {
    const modal = dialog.current!;
    const viewport = stage.current!;
    modal.showModal();
    viewport.focus({ preventScroll: true });
    const measure = () => {
      const next = viewport.getBoundingClientRect();
      const previous = stageRect.current;
      stageRect.current = next;
      if (previous?.width === next.width && previous.height === next.height) return;
      setSize({ width: next.width, height: next.height });
      laserRenderer.current?.resize(next.width, next.height);
      if (gesture.current?.mode === "laser") gesture.current.point = null;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => {
      observer.disconnect();
      laserRenderer.current?.clear();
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

  const input = useRef({ pan, zoom });
  input.current = { pan, zoom };
  useEffect(() => {
    const viewport = stage.current!;
    let pinchScale: number | null = null;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (pinchScale !== null) return;
      const lineMode = event.deltaMode === WheelEvent.DOM_DELTA_LINE;
      const pageMode = event.deltaMode === WheelEvent.DOM_DELTA_PAGE;
      const dx = event.deltaX * (pageMode ? viewport.clientWidth : lineMode ? 16 : 1);
      const dy = event.deltaY * (pageMode ? viewport.clientHeight : lineMode ? 16 : 1);
      if (event.ctrlKey || event.metaKey) {
        input.current.zoom(Math.exp(-Math.max(-300, Math.min(300, dy)) * .002), event);
      } else if (dx || dy) {
        input.current.pan(dx, dy);
      }
    };
    const startPinch = (event: Event) => {
      event.preventDefault();
      pinchScale = 1;
    };
    const changePinch = (event: Event & { scale?: number; clientX?: number; clientY?: number }) => {
      if (pinchScale === null) return;
      event.preventDefault();
      const next = event.scale ?? 0;
      if (!Number.isFinite(next) || next <= 0) return;
      input.current.zoom(next / pinchScale, event);
      pinchScale = next;
    };
    const endPinch = (event: Event) => {
      if (pinchScale !== null) event.preventDefault();
      pinchScale = null;
    };
    // WebKit emits GestureEvents, while Chromium delivers Ctrl+wheel for a trackpad pinch.
    viewport.addEventListener("wheel", wheel, { passive: false });
    viewport.addEventListener("gesturestart", startPinch, { passive: false });
    viewport.addEventListener("gesturechange", changePinch, { passive: false });
    viewport.addEventListener("gestureend", endPinch, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", wheel);
      viewport.removeEventListener("gesturestart", startPinch);
      viewport.removeEventListener("gesturechange", changePinch);
      viewport.removeEventListener("gestureend", endPinch);
    };
  }, []);

  function constrain(view: Camera): Camera {
    const viewScale = fitScale * view.zoom;
    const visibleWidth = width / viewScale;
    const visibleHeight = height / viewScale;
    // Allow room to move the map at its fitted size while keeping it within reach.
    const maxX = Math.max(0, (box.width - visibleWidth) / 2) + visibleWidth * .3;
    const maxY = Math.max(0, (box.height - visibleHeight) / 2) + visibleHeight * .3;
    return { zoom: view.zoom, x: Math.max(-maxX, Math.min(maxX, view.x)), y: Math.max(-maxY, Math.min(maxY, view.y)) };
  }

  function pan(dx: number, dy: number) {
    clearTrail();
    setCamera(view => {
      const from = constrain(view);
      const viewScale = fitScale * view.zoom;
      return constrain({ zoom: view.zoom, x: from.x + dx / viewScale, y: from.y + dy / viewScale });
    });
  }

  function clearTrail() {
    laserRenderer.current?.clear();
    if (gesture.current?.mode === "laser") gesture.current.point = null;
  }

  function zoom(factor: number, anchor?: { clientX?: number; clientY?: number }) {
    clearTrail();
    const rect = stageRect.current;
    const x = anchor?.clientX;
    const y = anchor?.clientY;
    const dx = rect && x !== undefined && Number.isFinite(x) ? x - rect.left - width / 2 : 0;
    const dy = rect && y !== undefined && Number.isFinite(y) ? y - rect.top - height / 2 : 0;
    setCamera(view => {
      const from = constrain(view);
      const zoom = Math.min(maxZoom, Math.max(minimumZoom, view.zoom * factor));
      if (zoom === view.zoom) return view;
      const offset = (1 / view.zoom - 1 / zoom) / fitScale;
      return constrain({ zoom, x: from.x + dx * offset, y: from.y + dy * offset });
    });
  }

  function fit() {
    clearTrail();
    setCamera(initialCamera);
  }

  function hideDot() {
    if (touchDot.current) touchDot.current.hidden = true;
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
    if (!laser && !laserRenderer.current && trail.current) {
      laserRenderer.current = createCanvasLaser(trail.current);
      const rect = stageRect.current;
      if (rect) laserRenderer.current?.resize(rect.width, rect.height);
    }
    setLaser(!laser);
  }

  function movePointer(event: PointerEvent<HTMLDivElement>) {
    const current = gesture.current;
    if (!current || current.id !== event.pointerId) return;
    if (current.mode === "pan") {
      if (current.point) pan(current.point.x - event.clientX, current.point.y - event.clientY);
      current.point = { x: event.clientX, y: event.clientY };
      return;
    }
    const samples = event.nativeEvent.getCoalescedEvents?.();
    if (samples?.length) {
      for (const sample of samples) drawLaser(current, sample);
    } else {
      drawLaser(current, event);
    }
  }

  function drawLaser(current: Gesture, event: { clientX: number; clientY: number; pointerType: string }) {
    const rect = stageRect.current;
    if (!rect) return;
    const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    if (point.x < 0 || point.y < 0 || point.x >= rect.width || point.y >= rect.height) {
      hideDot();
      current.point = null;
      return;
    }
    if (event.pointerType === "touch" && touchDot.current) {
      touchDot.current.style.transform = `translate(${point.x}px, ${point.y}px)`;
      touchDot.current.hidden = false;
    }
    if (current.point) laserRenderer.current?.line(current.point, point);
    current.point = point;
  }

  function startGesture(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || gesture.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const current: Gesture = laser ? { id: event.pointerId, mode: "laser", point: null }
      : { id: event.pointerId, mode: "pan", point: { x: event.clientX, y: event.clientY } };
    gesture.current = current;
    if (laser) drawLaser(current, event);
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
      case "ArrowLeft": pan(-64, 0); break;
      case "ArrowRight": pan(64, 0); break;
      case "ArrowUp": pan(0, -64); break;
      case "ArrowDown": pan(0, 64); break;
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
      data-tool={laser ? "laser" : panning ? "panning" : "pan"}
      tabIndex={-1}
      onPointerDown={startGesture}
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
      <canvas ref={trail} className="canvas-presentation-laser" aria-hidden="true" />
      <span ref={touchDot} className="canvas-presentation-touch-dot" aria-hidden="true" hidden />
    </div>
    <footer className="canvas-presentation-controls" role="group" aria-label="Controles de presentación">
      <div className="canvas-presentation-zoom" role="group" aria-label="Zoom">
        <button type="button" aria-label="Alejar" aria-disabled={camera.zoom === minimumZoom} onClick={() => zoom(1 / 1.25)}>−</button>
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
