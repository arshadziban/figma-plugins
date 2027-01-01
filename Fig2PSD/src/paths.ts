// Figma path strings to Photoshop knots, plus the small matrix and bounds helpers that go with them.

import type { BezierPath } from "ag-psd";
import type { LiveShape, Mat, Outline, PathData, Point } from "./model";

export const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];

/** Applies `b` first, then `a`. */
export const mul = (a: Mat, b: Mat): Mat => [
  a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
];

export const apply = (m: Mat, x: number, y: number): Point => ({ x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] });

export function invert(m: Mat): Mat | null {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!isFinite(det) || Math.abs(det) < 1e-12) return null;
  const a = m[3] / det, b = -m[1] / det, c = -m[2] / det, d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}

/** [inX, inY, x, y, outX, outY], the order Photoshop stores. */
export type Knot = [number, number, number, number, number, number];
export interface SubPath {
  knots: Knot[];
  open: boolean;
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-3;

export function parsePath(data: string, m: Mat = IDENTITY): SubPath[] {
  const tokens = data.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? [];
  const out: SubPath[] = [];
  let sub: SubPath | null = null;
  let i = 0;
  const point = () => {
    const x = Number(tokens[i++]), y = Number(tokens[i++]);
    if (!isFinite(x) || !isFinite(y)) throw new Error(`Bad path data near "${data.slice(0, 40)}"`);
    return apply(m, x, y);
  };
  const last = () => {
    if (!sub) throw new Error("Path data must start with M");
    return sub.knots[sub.knots.length - 1]!;
  };
  const curve = (c1: Point, c2: Point, p: Point) => {
    const k = last();
    k[4] = c1.x;
    k[5] = c1.y;
    sub!.knots.push([c2.x, c2.y, p.x, p.y, p.x, p.y]);
  };
  let command = "";
  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i]![0]!)) command = tokens[i++]!;
    else if (command === "Z") throw new Error("Bad path data after Z");
    switch (command) {
      case "M": {
        const p = point();
        sub = { knots: [[p.x, p.y, p.x, p.y, p.x, p.y]], open: true };
        out.push(sub);
        command = "L"; // further points after an M are lines
        break;
      }
      case "L": {
        const p = point();
        last();
        sub!.knots.push([p.x, p.y, p.x, p.y, p.x, p.y]);
        break;
      }
      case "C": {
        const c1 = point(), c2 = point(), p = point();
        curve(c1, c2, p);
        break;
      }
      case "Q": {
        const q = point(), p = point(), k = last();
        const x = k[2], y = k[3];
        curve({ x: x + (2 / 3) * (q.x - x), y: y + (2 / 3) * (q.y - y) }, { x: p.x + (2 / 3) * (q.x - p.x), y: p.y + (2 / 3) * (q.y - p.y) }, p);
        break;
      }
      case "Z": {
        if (!sub) break;
        sub.open = false;
        // The path usually returns to its start before closing: that is one knot, not two.
        const first = sub.knots[0]!, end = last();
        if (sub.knots.length > 1 && near(first[2], end[2]) && near(first[3], end[3])) {
          first[0] = end[0];
          first[1] = end[1];
          sub.knots.pop();
        }
        break;
      }
      default:
        throw new Error(`Unsupported path command "${command}"`);
    }
  }
  return out.filter((s) => s.knots.length > 1);
}

export interface ParsedPath {
  subs: SubPath[];
  rule: PathData["rule"];
}

export const parseOutline = (o: Outline): ParsedPath[] =>
  o.paths.map((p) => ({ subs: parsePath(p.data, o.matrix), rule: p.rule })).filter((p) => p.subs.length > 0);

function smooth(k: Knot): boolean {
  const ax = k[2] - k[0], ay = k[3] - k[1], bx = k[4] - k[2], by = k[5] - k[3];
  const a = Math.hypot(ax, ay), b = Math.hypot(bx, by);
  return a > 1e-3 && b > 1e-3 && Math.abs(ax * by - ay * bx) < 1e-3 * a * b && ax * bx + ay * by > 0;
}

/**
 * Each Figma path becomes one Photoshop path component: its first contour is combined with what came
 * before, and the following contours belong to it, so its fill rule decides which ones are holes.
 */
export function toBezierPaths(parsed: ParsedPath[]): BezierPath[] {
  return parsed.flatMap(({ subs, rule }) => subs.map((s, i) => ({
    open: s.open,
    ...(i === 0 ? { operation: "combine" as const } : {}),
    fillRule: rule === "EVENODD" ? ("even-odd" as const) : ("non-zero" as const),
    knots: s.knots.map((k) => ({ linked: smooth(k), points: [...k] })),
  })));
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Smallest and largest value of one coordinate along a cubic curve. */
function extent(a: number, b: number, c: number, d: number): [number, number] {
  let lo = Math.min(a, d), hi = Math.max(a, d);
  if (b >= lo && b <= hi && c >= lo && c <= hi) return [lo, hi];
  const qa = -a + 3 * b - 3 * c + d, qb = 2 * (a - 2 * b + c), qc = b - a;
  const roots: number[] = [];
  if (Math.abs(qa) < 1e-9) {
    if (Math.abs(qb) > 1e-9) roots.push(-qc / qb);
  } else {
    const disc = qb * qb - 4 * qa * qc;
    if (disc >= 0) roots.push((-qb + Math.sqrt(disc)) / (2 * qa), (-qb - Math.sqrt(disc)) / (2 * qa));
  }
  for (const t of roots) {
    if (t <= 0 || t >= 1) continue;
    const u = 1 - t;
    const v = u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  return [lo, hi];
}

export function pathBounds(parsed: ParsedPath[]): Box | null {
  const box: Box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const { subs } of parsed) {
    for (const { knots, open } of subs) {
      const n = knots.length;
      for (let i = 0; i < (open ? n - 1 : n); i++) {
        const a = knots[i]!, b = knots[(i + 1) % n]!;
        const [x0, x1] = extent(a[2], a[4], b[0], b[2]);
        const [y0, y1] = extent(a[3], a[5], b[1], b[3]);
        box.x0 = Math.min(box.x0, x0);
        box.x1 = Math.max(box.x1, x1);
        box.y0 = Math.min(box.y0, y0);
        box.y1 = Math.max(box.y1, y1);
      }
    }
  }
  return isFinite(box.x0) ? box : null;
}

/** How long a path is, along its curves. */
function pathLength({ knots, open }: SubPath): number {
  let length = 0;
  for (let i = 0; i < (open ? knots.length - 1 : knots.length); i++) {
    const a = knots[i]!, b = knots[(i + 1) % knots.length]!;
    let x = a[2], y = a[3];
    for (let k = 1; k <= 32; k++) {
      const t = k / 32, u = 1 - t, p = u * u * u, q = 3 * u * u * t, r = 3 * u * t * t, s = t * t * t;
      const nx = p * a[2] + q * a[4] + r * b[0] + s * b[2], ny = p * a[3] + q * a[5] + r * b[1] + s * b[3];
      length += Math.hypot(nx - x, ny - y);
      x = nx;
      y = ny;
    }
  }
  return length;
}

/**
 * Dashes the way Figma lays them: a line starts and ends with half a dash, and the pattern is stretched a
 * little so that it fits a whole number of times. Figma does this between every two corners; here it is
 * once for the whole path, so the dashes of a box can sit elsewhere than in Figma.
 */
export function fitDashes(parsed: ParsedPath[], dashes: number[]): { dashes: number[]; offset: number } {
  const subs = parsed.flatMap((p) => p.subs), pattern = dashes.length % 2 ? [...dashes, ...dashes] : dashes;
  const period = pattern.reduce((a, b) => a + b, 0), length = subs.length === 1 ? pathLength(subs[0]!) : 0;
  if (!(period > 0)) return { dashes: [], offset: 0 };
  const stretch = length > 0 ? length / (Math.max(1, Math.round(length / period)) * period) : 1;
  return { dashes: pattern.map((d) => d * stretch), offset: (pattern[0]! * stretch) / 2 };
}

/** A single upright rectangle with square corners: its pixels need no mask. */
export function isPlainRect(parsed: ParsedPath[]): boolean {
  const sub = parsed[0]?.subs[0];
  if (parsed.length !== 1 || parsed[0]!.subs.length !== 1 || !sub || sub.open || sub.knots.length !== 4) return false;
  return sub.knots.every((k, i) => {
    const n = sub.knots[(i + 1) % 4]!;
    const straight = near(k[0], k[2]) && near(k[1], k[3]) && near(k[4], k[2]) && near(k[5], k[3]);
    return straight && (near(k[2], n[2]) || near(k[3], n[3]));
  });
}

export type Radii = [number, number, number, number];

/** Shrinks corner radii together until neighbours fit on their shared side. Top left, top right, bottom right, bottom left. */
export function fitRadii(w: number, h: number, radii: Radii): Radii {
  const shrink = Math.min(1, w / (radii[0] + radii[1] || 1), w / (radii[2] + radii[3] || 1), h / (radii[0] + radii[3] || 1), h / (radii[1] + radii[2] || 1));
  return radii.map((r) => r * shrink) as Radii;
}

/**
 * Recognises an upright rectangle, rounded rectangle or ellipse by its outline, whatever kind of layer drew it,
 * such as a circle that was flattened to a vector. Every point of the outline has to lie on the shape.
 */
export function shapeFromPath(parsed: ParsedPath[]): LiveShape | undefined {
  const sub = parsed[0]?.subs[0], box = pathBounds(parsed);
  if (parsed.length !== 1 || parsed[0]!.subs.length !== 1 || !sub || sub.open || sub.knots.length < 3 || sub.knots.length > 12 || !box) return undefined;
  const { x0, y0, x1, y1 } = box, w = x1 - x0, h = y1 - y0;
  if (!(w > 0.5) || !(h > 0.5)) return undefined;
  const tolerance = 0.05 + 0.0005 * Math.max(w, h); // a curve is not quite a circle arc
  const points: Point[] = [];
  sub.knots.forEach((a, i) => {
    const b = sub.knots[(i + 1) % sub.knots.length]!;
    for (let t = 0; t < 1; t += 0.125) {
      const u = 1 - t, at = (p: number, q: number, r: number, s: number) => u * u * u * p + 3 * u * u * t * q + 3 * u * t * t * r + t * t * t * s;
      points.push({ x: at(a[2], a[4], b[0], b[2]), y: at(a[3], a[5], b[1], b[3]) });
    }
  });

  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  if (points.every((p) => Math.abs(Math.hypot((p.x - cx) / (w / 2), (p.y - cy) / (h / 2)) - 1) * (Math.min(w, h) / 2) < tolerance)) return { type: "ellipse", box, radii: [0, 0, 0, 0] };

  // A corner's radius is how far from it the two sides begin.
  const on = (v: number, edge: number) => Math.abs(v - edge) < 0.02;
  const radius = (x: number, y: number) => {
    const beside = sub.knots.filter((k) => on(k[2], x)).map((k) => Math.abs(k[3] - y)), along = sub.knots.filter((k) => on(k[3], y)).map((k) => Math.abs(k[2] - x));
    const a = Math.min(...beside), b = Math.min(...along);
    return Math.abs(a - b) < tolerance ? (a + b < 0.04 ? 0 : (a + b) / 2) : NaN;
  };
  const radii: Radii = [radius(x0, y0), radius(x1, y0), radius(x1, y1), radius(x0, y1)];
  if (!radii.every(isFinite)) return undefined;
  const fits = (p: Point) => {
    const left = p.x < cx, top = p.y < cy, r = radii[top ? (left ? 0 : 1) : left ? 3 : 2]!;
    const dx = left ? p.x - x0 : x1 - p.x, dy = top ? p.y - y0 : y1 - p.y;
    return dx < r && dy < r ? Math.abs(Math.hypot(r - dx, r - dy) - r) < tolerance : Math.min(dx, dy) < tolerance;
  };
  return points.every(fits) ? { type: "rect", box, radii } : undefined;
}

const ARC = 1 - 0.5522847498; // control point distance from the corner, for a quarter circle

/** Used when Figma gives no geometry for a box-shaped layer. Radii: top left, top right, bottom right, bottom left. */
export function roundedRect(w: number, h: number, radii: Radii = [0, 0, 0, 0]): PathData {
  const [tl, tr, br, bl] = fitRadii(w, h, radii);
  const k = ARC;
  const corner = (r: number, c: string) => (r > 0 ? ` C ${c}` : "");
  return {
    rule: "NONZERO",
    data: `M ${tl} 0 L ${w - tr} 0${corner(tr, `${w - tr * k} 0 ${w} ${tr * k} ${w} ${tr}`)}` +
      ` L ${w} ${h - br}${corner(br, `${w} ${h - br * k} ${w - br * k} ${h} ${w - br} ${h}`)}` +
      ` L ${bl} ${h}${corner(bl, `${bl * k} ${h} 0 ${h - bl * k} 0 ${h - bl}`)}` +
      ` L 0 ${tl}${corner(tl, `0 ${tl * k} ${tl * k} 0 ${tl} 0`)} Z`,
  };
}

/** Used when Figma gives no geometry for a full ellipse. */
export function ellipsePath(w: number, h: number): PathData {
  const x = w / 2, y = h / 2, kx = x * ARC, ky = y * ARC;
  return {
    rule: "NONZERO",
    data: `M ${w} ${y} C ${w} ${h - ky} ${w - kx} ${h} ${x} ${h} C ${kx} ${h} 0 ${h - ky} 0 ${y} C 0 ${ky} ${kx} 0 ${x} 0 C ${w - kx} 0 ${w} ${ky} ${w} ${y} Z`,
  };
}

/** A w x h box after an upright matrix (quarter turns and flips), with each radius on the document corner it lands on. */
export function uprightBox(m: Mat, w: number, h: number, radii: Radii): { box: Box; radii: Radii } {
  const corners = [apply(m, 0, 0), apply(m, w, 0), apply(m, w, h), apply(m, 0, h)];
  const xs = corners.map((p) => p.x), ys = corners.map((p) => p.y);
  const box: Box = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  const moved: Radii = [0, 0, 0, 0];
  corners.forEach((p, i) => {
    const left = p.x < (box.x0 + box.x1) / 2, top = p.y < (box.y0 + box.y1) / 2;
    moved[top ? (left ? 0 : 1) : left ? 3 : 2] = radii[i]!;
  });
  return { box, radii: moved };
}
