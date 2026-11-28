import type { Point } from "./canvasModel";

interface Area { left: number; top: number; right: number; bottom: number }
interface Batch { path: Path2D; area: Area }

const trailDuration = 1500;
const strokeWidth = 4;

function combine(a: Area, b: Area): Area {
  return {
    left: Math.min(a.left, b.left), top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom),
  };
}

export function createCanvasLaser(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d");
  if (!context) return null;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const frames: Array<Batch & { startedAt: number }> = [];
  let pending: Batch | null = null;
  let frameId: number | null = null;
  let lastArea: Area | null = null;

  const erase = () => {
    if (!lastArea) return;
    // Clear only the previously painted area, including the round caps and antialiasing.
    const { left, top, right, bottom } = lastArea;
    const margin = strokeWidth / 2 + 1;
    context.clearRect(left - margin, top - margin, right - left + 2 * margin, bottom - top + 2 * margin);
    lastArea = null;
  };

  const draw = (now: number) => {
    frameId = null;
    erase();
    if (pending) {
      frames.push({ ...pending, startedAt: now });
      pending = null;
    }
    while (frames.length && now - frames[0].startedAt >= trailDuration) frames.shift();
    for (const { path, area, startedAt } of frames) {
      context.globalAlpha = .85 * (motion.matches ? 1 : 1 - (now - startedAt) / trailDuration);
      context.stroke(path);
      lastArea = lastArea ? combine(lastArea, area) : area;
    }
    if (frames.length) frameId = requestAnimationFrame(draw);
  };

  function clear() {
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = null;
    pending = null;
    frames.length = 0;
    erase();
  }

  return {
    clear,
    resize(width: number, height: number) {
      if (!width || !height) return;
      const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(8_000_000 / (width * height)));
      const pixelWidth = Math.max(1, Math.round(width * ratio));
      const pixelHeight = Math.max(1, Math.round(height * ratio));
      clear();
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      context.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
      context.strokeStyle = "#e52438";
      context.lineWidth = strokeWidth;
      context.lineCap = "round";
    },
    line(from: Point, to: Point) {
      if (from.x === to.x && from.y === to.y) return;
      const area = {
        left: Math.min(from.x, to.x), right: Math.max(from.x, to.x),
        top: Math.min(from.y, to.y), bottom: Math.max(from.y, to.y),
      };
      if (!pending) pending = { path: new Path2D(), area };
      else pending.area = combine(pending.area, area);
      pending.path.moveTo(from.x, from.y);
      pending.path.lineTo(to.x, to.y);
      if (frameId === null) frameId = requestAnimationFrame(draw);
    },
  };
}
