import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { BIOME_FILL, UNKNOWN_FILL } from "../site/logic.ts";
import { west89Families } from "./family.ts";
import { CHUNK, familyGroups, fitBounds, moveMap, padBounds, project,
  type Bounds, type FamilyDot, type ExploredTerrain, type Fit, type MapPose, type ScreenPoint, type TerrainChunk } from "./minimap.ts";
import "./explored.css";
import "./family.css";

const textures = new WeakMap<TerrainChunk, HTMLCanvasElement>();
const colors = Array.from({ length: 8 }, (_, i) => parseInt((BIOME_FILL[i] ?? UNKNOWN_FILL).slice(1), 16));

function texture(chunk: TerrainChunk) {
  const stored = textures.get(chunk);
  if (stored) return stored;
  const c = document.createElement("canvas");
  c.width = c.height = CHUNK;
  const ctx = c.getContext("2d")!;
  const pixels = ctx.createImageData(CHUNK, CHUNK);
  for (let y = 0; y < CHUNK; y++) {
    for (let x = 0; x < CHUNK; x++) {
      const code = chunk.pixels[y * CHUNK + x];
      if (!code) continue;
      const rgb = colors[code - 1];
      const offset = 4 * ((CHUNK - 1 - y) * CHUNK + x);
      pixels.data[offset] = rgb >> 16;
      pixels.data[offset + 1] = (rgb >> 8) & 255;
      pixels.data[offset + 2] = rgb & 255;
      pixels.data[offset + 3] = 255;
    }
  }
  ctx.putImageData(pixels, 0, 0);
  textures.set(chunk, c);
  return c;
}

/** Both scales use the same indexed terrain. Every nonempty block has at least
 * one backing pixel and adjacent chunk edges snap to the same boundary. */
export function paintTerrain(g: CanvasRenderingContext2D, atlas: ExploredTerrain, f: Fit, res: number) {
  const { block, chunks } = atlas.level(f.scale * res);
  const px = (x: number) => Math.round((x * block - .5 - f.wx0) * f.scale * res);
  const py = (y: number) => Math.round((f.wy1 - (y * block - .5)) * f.scale * res);
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.imageSmoothingEnabled = false;
  for (const tile of chunks) {
    const x0 = px(tile.x), y0 = py(tile.y + CHUNK);
    if (x0 >= g.canvas.width || y0 >= g.canvas.height) continue;
    const x1 = px(tile.x + CHUNK), y1 = py(tile.y);
    if (x1 <= 0 || y1 <= 0) continue;
    g.drawImage(texture(tile), x0, y0, x1 - x0, y1 - y0);
  }
}

/** Dark edging and a narrow paper halo hold up against snow, jungle and
 * uncharted ground. A shared marker shows slices in proportion to family
 * membership. Zoom separates people who occupy different tiles. */
export function paintFamilyDots(g: CanvasRenderingContext2D, dots: FamilyDot[], fit: Fit,
                                width: number, height: number, inset: boolean) {
  const ink = "#1f1a14", paper = "#fffdf7";
  const tau = 2 * Math.PI;
  for (const { px, py, radius, focus, members } of familyGroups(dots, fit, width, height, inset)) {
    if (focus) {
      const r = radius + (inset ? 3 : 4);
      g.lineWidth = inset ? 3.5 : 4.5;
      g.strokeStyle = ink;
      g.strokeRect(px - r, py - r, 2 * r, 2 * r);
      g.lineWidth = inset ? 1.8 : 2.5;
      g.strokeStyle = "#f4d77e";
      g.strokeRect(px - r, py - r, 2 * r, 2 * r);
    }
    g.beginPath();
    g.arc(px, py, radius, 0, tau);
    g.fillStyle = paper;
    g.fill();
    g.strokeStyle = paper;
    g.lineWidth = inset ? 3.3 : 4;
    g.stroke();

    let start = -Math.PI / 2;
    for (const family of [...west89Families, null]) {
      const n = members.filter(d => d.family === family).length;
      if (!n) continue;
      const end = start + tau * n / members.length;
      g.beginPath();
      if (n !== members.length) g.moveTo(px, py);
      g.arc(px, py, radius, start, end);
      g.fillStyle = family?.color ?? "#b7ad9f";
      g.fill();
      start = end;
    }
    g.beginPath();
    g.arc(px, py, radius, 0, tau);
    g.strokeStyle = ink;
    g.lineWidth = inset ? 1.3 : 1.6;
    g.stroke();
    if (!inset && members.length > 1) {
      g.font = "bold 12px sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillStyle = ink;
      g.fillText(String(members.length), px, py + .5);
    }
  }
}

interface Props {
  terrain: ExploredTerrain;
  bounds: Bounds;
  dots: FamilyDot[];
  camera: ScreenPoint | null;
  cameraBox: Bounds | null;
  onClose: () => void;
}

function gesture(points: Map<number, ScreenPoint>) {
  const [a, b] = points.values();
  if (!b) return { center: a, length: 1 };
  return { center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
           length: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
}

export function ExploredMap({ terrain, bounds, dots, camera, cameraBox, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const surface = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 1, height: 1, res: 1 });
  const [manual, setManual] = useState<MapPose | null>(null);
  const pointers = useRef(new Map<number, ScreenPoint>());
  const { width: w, height: h, res } = size;
  const { x0, x1, y0, y1 } = bounds;
  const minimum = fitBounds(padBounds(bounds), w, h).scale;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const pose = manual ?? { x: cx, y: cy, scale: minimum };
  const center = { x: w / 2, y: h / 2 };

  useLayoutEffect(() => {
    const el = dialog.current!;
    const canvas = surface.current!;
    el.showModal();
    const resize = () => setSize({ width: Math.max(1, canvas.clientWidth), height: Math.max(1, canvas.clientHeight),
                                  res: Math.min(window.devicePixelRatio || 1, 2) });
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();
    return () => { observer.disconnect(); el.close(); };
  }, []);

  const adjust = useCallback((from: ScreenPoint, to: ScreenPoint, ratio: number) => {
    setManual(prev => moveMap(prev ?? { x: cx, y: cy, scale: minimum }, from, to,
                             ratio, w, h, { x0, x1, y0, y1 }, minimum));
  }, [w, h, cx, cy, minimum, x0, x1, y0, y1]);

  useEffect(() => {
    const canvas = surface.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const p = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? h : 1);
      adjust(p, p, Math.exp(-Math.max(-300, Math.min(300, delta)) * .003));
    };
    canvas.addEventListener("wheel", wheel, { passive: false });
    return () => canvas.removeEventListener("wheel", wheel);
  }, [adjust, h]);

  function point(e: PointerEvent<HTMLCanvasElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  function start(e: PointerEvent<HTMLCanvasElement>) {
    if (e.button !== 0 || pointers.current.size >= 2) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, point(e));
  }
  function drag(e: PointerEvent<HTMLCanvasElement>) {
    if (!pointers.current.has(e.pointerId)) return;
    const before = gesture(pointers.current);
    pointers.current.set(e.pointerId, point(e));
    const after = gesture(pointers.current);
    adjust(before.center, after.center, after.length / before.length);
  }
  function release(e: PointerEvent<HTMLCanvasElement>) { pointers.current.delete(e.pointerId); }

  useLayoutEffect(() => {
    const g = surface.current?.getContext("2d");
    if (!g || w <= 1 || h <= 1) return;
    const fit = { scale: pose.scale, wx0: pose.x - w / 2 / pose.scale, wy1: pose.y + h / 2 / pose.scale };
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, g.canvas.width, g.canvas.height);
    paintTerrain(g, terrain, fit, res);
    g.setTransform(res, 0, 0, res, 0, 0);
    if (cameraBox) {
      const a = project(fit, cameraBox.x0, cameraBox.y1);
      const b = project(fit, cameraBox.x1, cameraBox.y0);
      g.strokeStyle = "#332b22";
      g.lineWidth = 3;
      g.strokeRect(a.px, a.py, b.px - a.px, b.py - a.py);
      g.strokeStyle = "#fffdf7";
      g.lineWidth = 1.5;
      g.strokeRect(a.px, a.py, b.px - a.px, b.py - a.py);
    }
    paintFamilyDots(g, dots, fit, w, h, false);
  }, [terrain, dots, cameraBox, pose.x, pose.y, pose.scale, w, h, res]);

  const zoom = (ratio: number) => adjust(center, center, ratio);
  const locate = () => camera && setManual({ x: camera.x, y: camera.y, scale: Math.max(10, minimum) });
  return createPortal(
    <dialog className="explored" ref={dialog} aria-labelledby="explored-title" aria-describedby="explored-help"
      onCancel={e => { e.preventDefault(); onClose(); }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={e => {
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        switch (e.key) {
          case "ArrowUp": adjust(center, { ...center, y: center.y + 60 }, 1); break;
          case "ArrowDown": adjust(center, { ...center, y: center.y - 60 }, 1); break;
          case "ArrowLeft": adjust(center, { ...center, x: center.x + 60 }, 1); break;
          case "ArrowRight": adjust(center, { ...center, x: center.x - 60 }, 1); break;
          case "+": case "=": zoom(2); break;
          case "-": zoom(.5); break;
          case "Home": setManual(null); break;
          default: return;
        }
        e.preventDefault();
      }}>
      <header>
        <div><h2 id="explored-title">Explored terrain</h2>
          <span>{terrain.count.toLocaleString("en-US")} tiles · {dots.length} alive</span></div>
        <ul className="west89-families" aria-label="Living people by family">
          {west89Families.map(f => {
            const count = dots.filter(d => d.family === f).length;
            return <li key={f.name}><i aria-hidden="true" style={{ backgroundColor: f.color }} />{f.name} <b>{count}</b></li>;
          })}
        </ul>
        <button type="button" onClick={onClose}>Close</button>
      </header>
      <canvas ref={surface} width={Math.round(w * res)} height={Math.round(h * res)}
        aria-label="Explored terrain, living people and the current camera view"
        onPointerDown={start} onPointerMove={drag} onPointerUp={release} onPointerCancel={release}
        onLostPointerCapture={release} onDoubleClick={e => {
          const rect = e.currentTarget.getBoundingClientRect();
          const p = { x: e.clientX - rect.left, y: e.clientY - rect.top };
          adjust(p, p, 2);
        }} />
      <footer>
        <div className="explored-info">
          <span>{camera ? "Camera (" + camera.x + ", " + camera.y + ")" : "No active camera"}</span>
          <small id="explored-help">Drag to pan · Pinch or scroll to zoom</small>
        </div>
        <div className="explored-tools">
          <button type="button" onClick={() => zoom(.5)} aria-label="Zoom out" disabled={pose.scale <= minimum}>−</button>
          <button type="button" onClick={() => zoom(2)} aria-label="Zoom in" disabled={pose.scale >= 64}>+</button>
          <button type="button" onClick={() => setManual(null)}>Fit</button>
          <button type="button" onClick={locate} disabled={!camera}>Camera</button>
        </div>
      </footer>
    </dialog>, document.body);
}
