// Browser-side flower art: the hand-drawn shapes (daisy, tulip, bellflower) in OHOL's ink style
// (black outline, flat fill) and recoloured copies of the real flower sprites. Cached per shape and
// colour. See flower.ts for the catalogue and compose.ts (flowerOp) for placement.

import { FLOWER_ART, flowerCentreHex, flowerHex, recolorFlowerPixels } from "./flower.ts";
import { hexToRgb } from "./appearance.ts";
import type { SpriteMeta } from "./types.ts";

/** Canvas side for hand-drawn flowers (drawn scaled down, so lines stay crisp at portrait sizes). */
const ART_PX = 64;
const INK = "#1b1611";
const LEAF = "#5f8f2c";

export interface FlowerImage {
  img: HTMLCanvasElement;
  /** the flower fills this box of the image (px), centred in it */
  w: number;
  h: number;
}

const cache = new Map<string, FlowerImage>();

function newCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return [c, c.getContext("2d", { willReadFrequently: true })!];
}

function ink(g: CanvasRenderingContext2D, fill: string, width = 4.4) {
  g.fillStyle = fill;
  g.fill();
  g.lineWidth = width;
  g.lineJoin = "round";
  g.strokeStyle = INK;
  g.stroke();
}

function drawDaisy(g: CanvasRenderingContext2D, petal: string, centre: string) {
  const c = ART_PX / 2;
  const n = 9;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + 0.2;
    g.save();
    g.translate(c + Math.cos(a) * 15, c + Math.sin(a) * 15);
    g.rotate(a + Math.PI / 2);
    g.beginPath();
    g.ellipse(0, 0, 6.2, 13, 0, 0, Math.PI * 2);
    ink(g, petal, 3.8);
    g.restore();
  }
  g.beginPath();
  g.arc(c, c, 9, 0, Math.PI * 2);
  ink(g, centre, 4);
  // a few seeds
  g.fillStyle = INK;
  for (const [dx, dy] of [[-3, -2], [2, -3], [3, 2], [-2, 3], [0, 0]]) g.fillRect(c + dx - 0.9, c + dy - 0.9, 1.8, 1.8);
}

function drawTulip(g: CanvasRenderingContext2D, petal: string) {
  // leaf stub so it reads as a flower tucked in, not a cup
  g.beginPath();
  g.moveTo(30, 50);
  g.quadraticCurveTo(42, 58, 52, 52);
  g.quadraticCurveTo(42, 46, 30, 50);
  ink(g, LEAF, 2.6);
  g.beginPath();
  g.moveTo(32, 54);
  g.bezierCurveTo(16, 54, 10, 40, 12, 24);
  g.lineTo(14, 9);
  g.lineTo(23, 19);
  g.lineTo(32, 6);
  g.lineTo(41, 19);
  g.lineTo(50, 9);
  g.lineTo(52, 24);
  g.bezierCurveTo(54, 40, 48, 54, 32, 54);
  g.closePath();
  ink(g, petal);
  // the front petal's edges
  g.beginPath();
  g.moveTo(23, 19);
  g.quadraticCurveTo(20, 40, 30, 53);
  g.moveTo(41, 19);
  g.quadraticCurveTo(44, 40, 34, 53);
  g.lineWidth = 2.8;
  g.strokeStyle = INK;
  g.stroke();
}

function drawBell(g: CanvasRenderingContext2D, petal: string) {
  // calyx + bell hanging from it, mouth scalloped
  g.beginPath();
  g.moveTo(32, 4);
  g.lineTo(32, 13);
  g.lineWidth = 3.2;
  g.strokeStyle = INK;
  g.stroke();
  g.beginPath();
  g.moveTo(32, 12);
  g.bezierCurveTo(20, 12, 17, 26, 16, 38);
  g.quadraticCurveTo(14, 47, 8, 52);
  // scalloped rim: four lobes
  const lobes = 4;
  const x0 = 8;
  const x1 = 56;
  for (let i = 0; i < lobes; i++) {
    const a = x0 + ((x1 - x0) * i) / lobes;
    const b = x0 + ((x1 - x0) * (i + 1)) / lobes;
    g.quadraticCurveTo((a + b) / 2, 62, b, 52);
  }
  g.quadraticCurveTo(50, 47, 48, 38);
  g.bezierCurveTo(47, 26, 44, 12, 32, 12);
  g.closePath();
  ink(g, petal);
  g.beginPath();
  g.moveTo(26, 13);
  g.lineTo(32, 19);
  g.lineTo(38, 13);
  g.quadraticCurveTo(32, 8, 26, 13);
  ink(g, LEAF, 2.4);
  // inner fold lines
  g.beginPath();
  g.moveTo(26, 24);
  g.quadraticCurveTo(22, 40, 20, 52);
  g.moveTo(38, 24);
  g.quadraticCurveTo(42, 40, 44, 52);
  g.lineWidth = 2.6;
  g.strokeStyle = INK;
  g.stroke();
}

/**
 * The flower image for a shape and colour, or null while its sprite is still loading.
 * `sprite` is the loaded sprite image + meta for sprite-based shapes.
 */
export function flowerImage(
  shape: string,
  color: string,
  sprite: { img: HTMLImageElement; meta: SpriteMeta } | null,
): FlowerImage | null {
  const key = `${shape}|${color}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const art = FLOWER_ART[shape] ?? FLOWER_ART.daisy;
  const hex = flowerHex(color);
  let out: FlowerImage;
  if (art.sprite !== undefined) {
    if (!sprite) return null;
    const { img, meta } = sprite;
    // crop to the visible box (+1 px of the soft edge)
    const vw = Math.min(meta.w, meta.vw + 2);
    const vh = Math.min(meta.h, meta.vh + 2);
    const sx = Math.max(0, Math.round(meta.w / 2 + meta.cx - vw / 2));
    const sy = Math.max(0, Math.round(meta.h / 2 + meta.cy - vh / 2));
    const [cv, g] = newCanvas(vw, vh);
    g.drawImage(img, sx, sy, vw, vh, 0, 0, vw, vh);
    const data = g.getImageData(0, 0, vw, vh);
    recolorFlowerPixels(data.data, vw, vh, hexToRgb(hex), { keepCentre: art.keepCentre, warmPetals: color === "yellow" || color === "orange" });
    g.putImageData(data, 0, 0);
    out = { img: cv, w: vw, h: vh };
  } else {
    const [cv, g] = newCanvas(ART_PX, ART_PX);
    if (shape === "tulip") drawTulip(g, hex);
    else if (shape === "bell") drawBell(g, hex);
    else drawDaisy(g, hex, flowerCentreHex(color));
    out = { img: cv, w: ART_PX, h: ART_PX };
  }
  cache.set(key, out);
  return out;
}
