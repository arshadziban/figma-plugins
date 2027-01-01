// Draws the pixels a PSD has to carry for every layer, every mask and the whole document. Opacity,
// blending and effects stay out of the layer pixels: those are separate, editable PSD properties.
// The canvas comes from outside: the browser's, passed in by the UI.

import { BLEND } from "./model";
import type { DocModel, GradientStop, LayerModel, MaskModel, Mat, PixelFill, Placed, ShapeFill, StrokeModel, TextModel, Warning } from "./model";
import { type Box, type ParsedPath, apply, fitDashes, invert, isPlainRect, parseOutline, pathBounds } from "./paths";
import { MAX_PIXELS, MAX_SIDE } from "./photoshop";
import { layoutText } from "./text";

type Picture = CanvasImageSource & { width: number; height: number };

export interface CanvasEnv {
  create(width: number, height: number): HTMLCanvasElement;
  decode(bytes: Uint8Array): Promise<Picture>;
}

export interface Pixels {
  left: number;
  top: number;
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface Painted {
  layers: Map<LayerModel, Pixels>;
  masks: Map<MaskModel, Pixels>;
  composite: Pixels;
}

interface Surface {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  left: number;
  top: number;
}

const css = (c: { r: number; g: number; b: number }, alpha = 1) =>
  `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${alpha})`;

const isBlank = (data: Uint8ClampedArray) => {
  for (let i = 3; i < data.length; i += 4) if (data[i]) return false;
  return true;
};

const union = (a: Box | null, b: Box | null): Box | null =>
  !a || !b ? a ?? b : { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };

const placedBox = (p: Placed): Box => ({ x0: p.x, y0: p.y, x1: p.x + p.w, y1: p.y + p.h });

function textBox(t: TextModel): Box {
  const corners = [apply(t.matrix, 0, 0), apply(t.matrix, t.w, 0), apply(t.matrix, 0, t.h), apply(t.matrix, t.w, t.h)];
  const xs = corners.map((c) => c.x), ys = corners.map((c) => c.y);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

/** How far a stroke can reach past its path. */
function strokeReach(s: StrokeModel): number {
  if (s.align === "INSIDE") return 0;
  const side = s.align === "OUTSIDE" ? s.width : s.width / 2;
  return side * (s.join === "MITER" ? Math.min(Math.max(s.miterLimit, Math.SQRT2), 10) : Math.SQRT2);
}

function layerBox(l: LayerModel): Box | null {
  if (l.kind === "group") return l.children.filter((c) => c.visible).map(layerBox).reduce(union, null);
  if (l.kind === "png") return placedBox(l.png);
  if (l.kind === "text") return pathBounds(parseOutline(l.glyphs)) ?? textBox(l);
  const box = pathBounds(parseOutline(l.outline));
  if (!box || l.kind !== "shape" || !l.stroke) return box;
  const r = strokeReach(l.stroke);
  return { x0: box.x0 - r, y0: box.y0 - r, x1: box.x1 + r, y1: box.y1 + r };
}

// ---- Drawing --------------------------------------------------------------------------------

function trace(ctx: CanvasRenderingContext2D, { subs }: ParsedPath) {
  ctx.beginPath();
  for (const { knots, open } of subs) {
    ctx.moveTo(knots[0]![2], knots[0]![3]);
    const n = knots.length;
    for (let i = 0; i < (open ? n - 1 : n); i++) {
      const a = knots[i]!, b = knots[(i + 1) % n]!;
      ctx.bezierCurveTo(a[4], a[5], b[0], b[1], b[2], b[3]);
    }
    if (!open) ctx.closePath();
  }
}

/**
 * Draws one surface onto another. In canvas pixels, not document coordinates: some canvases put the
 * image in the wrong place when a shifted origin meets a blend mode.
 */
function stamp(on: Surface, by: Surface, mode: GlobalCompositeOperation, alpha = 1) {
  const { ctx } = on;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = alpha;
  ctx.globalCompositeOperation = mode;
  ctx.drawImage(by.canvas, by.left - on.left, by.top - on.top);
  ctx.restore();
}

/** Fills with the current fillStyle; `m` is the space that style is defined in. */
function fillPaths(ctx: CanvasRenderingContext2D, paths: ParsedPath[], m?: Mat) {
  for (const p of paths) {
    trace(ctx, p);
    ctx.save();
    if (m) ctx.transform(...m);
    ctx.fill(p.rule === "EVENODD" ? "evenodd" : "nonzero");
    ctx.restore();
  }
}

function addStops(g: CanvasGradient, stops: GradientStop[]) {
  for (const s of stops) g.addColorStop(Math.min(Math.max(s.position, 0), 1), css(s.color, s.alpha));
  return g;
}

function vectorStyle(ctx: CanvasRenderingContext2D, fill: ShapeFill): string | CanvasGradient {
  if (fill.type === "solid") return css(fill.color, fill.alpha);
  if (fill.type === "radial") return addStops(ctx.createRadialGradient(fill.centre.x, fill.centre.y, 0, fill.centre.x, fill.centre.y, fill.radius), fill.stops);
  const { from, to, stops } = fill;
  return addStops(ctx.createLinearGradient(from.x, from.y, to.x, to.y), stops);
}

export function createPainter(env: CanvasEnv, doc: { width: number; height: number }, images: ReadonlyMap<string, Uint8Array>) {
  const pictures = new Map<string, Promise<Picture>>();
  const picture = (hash: string) => {
    let p = pictures.get(hash);
    if (!p) {
      const bytes = images.get(hash);
      p = bytes ? env.decode(bytes) : Promise.reject(new Error("the image could not be read"));
      pictures.set(hash, p);
    }
    return p;
  };

  /** A canvas over `box`, drawn in document coordinates. Oversized bleed is cut to the document. */
  const surface = (box: Box | null): Surface | null => {
    if (!box) return null;
    let x0 = Math.floor(box.x0 + 1e-3), y0 = Math.floor(box.y0 + 1e-3), x1 = Math.ceil(box.x1 - 1e-3), y1 = Math.ceil(box.y1 - 1e-3);
    if (x1 - x0 > MAX_SIDE || y1 - y0 > MAX_SIDE || (x1 - x0) * (y1 - y0) > MAX_PIXELS) {
      x0 = Math.max(x0, 0);
      y0 = Math.max(y0, 0);
      x1 = Math.min(x1, doc.width);
      y1 = Math.min(y1, doc.height);
    }
    if (!(x1 > x0) || !(y1 > y0)) return null;
    const canvas = env.create(x1 - x0, y1 - y0);
    const ctx = canvas.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
    if (!ctx) throw new Error("this size is too large to draw");
    ctx.imageSmoothingQuality = "high";
    ctx.translate(-x0, -y0);
    return { canvas, ctx, left: x0, top: y0 };
  };

  const read = (s: Surface): Pixels => {
    const { width, height } = s.canvas;
    return { left: s.left, top: s.top, width, height, data: s.ctx.getImageData(0, 0, width, height).data };
  };

  /** Figma snaps its PNGs to whole pixels, so keep them pixel for pixel when the size agrees. */
  const drawPlaced = async (ctx: CanvasRenderingContext2D, p: Placed) => {
    const img = await env.decode(p.bytes);
    if (Math.abs(img.width - p.w) <= 2 && Math.abs(img.height - p.h) <= 2) ctx.drawImage(img, Math.floor(p.x + 1e-3), Math.floor(p.y + 1e-3));
    else ctx.drawImage(img, p.x, p.y, p.w, p.h);
  };
  const placedSurface = async (p: Placed): Promise<Surface | null> => {
    const s = surface({ x0: p.x, y0: p.y, x1: Math.floor(p.x + 1e-3) + Math.ceil(p.w) + 1, y1: Math.floor(p.y + 1e-3) + Math.ceil(p.h) + 1 });
    if (s) await drawPlaced(s.ctx, p);
    return s;
  };

  const drawStroke = (s: Surface, box: Box, paths: ParsedPath[], stroke: StrokeModel) => {
    const layer = surface(box);
    if (!layer) return;
    const { ctx } = layer;
    const outlined = stroke.align !== "CENTER";
    ctx.strokeStyle = stroke.gradient ? vectorStyle(ctx, stroke.gradient) : css(stroke.color);
    ctx.lineWidth = stroke.width * (outlined ? 2 : 1);
    ctx.lineCap = stroke.cap === "ROUND" ? "round" : stroke.cap === "SQUARE" ? "square" : "butt";
    ctx.lineJoin = stroke.join === "ROUND" ? "round" : stroke.join === "BEVEL" ? "bevel" : "miter";
    ctx.miterLimit = stroke.miterLimit;
    const fit = fitDashes(paths, stroke.dashes);
    ctx.setLineDash(fit.dashes);
    ctx.lineDashOffset = fit.offset;
    for (const p of paths) {
      trace(ctx, p);
      ctx.stroke();
    }
    if (outlined) {
      const shape = surface(box)!;
      shape.ctx.fillStyle = "#000";
      fillPaths(shape.ctx, paths);
      stamp(layer, shape, stroke.align === "INSIDE" ? "destination-in" : "destination-out");
    }
    stamp(s, layer, "source-over", stroke.opacity);
  };

  const drawImageFill = async (ctx: CanvasRenderingContext2D, fill: Extract<PixelFill, { type: "image" }>) => {
    const { w, h, mode } = fill;
    const img = await picture(fill.hash);
    ctx.save();
    ctx.transform(...fill.matrix);
    if (mode === "CROP") {
      const back = invert(fill.crop ?? [1, 0, 0, 1, 0, 0]);
      if (!back) throw new Error("the image crop could not be read");
      ctx.transform(w, 0, 0, h, 0, 0);
      ctx.transform(...back);
      ctx.drawImage(img, 0, 0, 1, 1);
    } else if (mode === "TILE") {
      const turned = fill.rotation % 180 !== 0;
      const tile = env.create(turned ? img.height : img.width, turned ? img.width : img.height);
      const t = tile.getContext("2d") as CanvasRenderingContext2D;
      t.translate(tile.width / 2, tile.height / 2);
      t.rotate((fill.rotation * Math.PI) / 180);
      t.drawImage(img, -img.width / 2, -img.height / 2);
      ctx.scale(fill.tileScale, fill.tileScale);
      ctx.fillStyle = ctx.createPattern(tile, "repeat")!;
      ctx.fillRect(0, 0, w / fill.tileScale, h / fill.tileScale);
    } else {
      const turned = fill.rotation % 180 !== 0;
      const ratios = [w / (turned ? img.height : img.width), h / (turned ? img.width : img.height)] as const;
      const s = mode === "FIT" ? Math.min(...ratios) : Math.max(...ratios);
      ctx.translate(w / 2, h / 2);
      ctx.rotate((fill.rotation * Math.PI) / 180);
      ctx.drawImage(img, (-img.width * s) / 2, (-img.height * s) / 2, img.width * s, img.height * s);
    }
    ctx.restore();
  };

  const drawPixelFill = async (s: Surface, paths: ParsedPath[], fill: PixelFill) => {
    const { ctx } = s;
    // A plain rectangle has no vector mask, so its pixels are cut here; anything else fills its box.
    const area: ParsedPath[] = isPlainRect(paths) ? paths : [{
      rule: "NONZERO",
      subs: [{ open: false, knots: ([[0, 0], [1, 0], [1, 1], [0, 1]] as const).map(([u, v]) => {
        const x = s.left + u * s.canvas.width, y = s.top + v * s.canvas.height;
        return [x, y, x, y, x, y];
      }) }],
    }];
    if (fill.type === "image") {
      ctx.save();
      trace(ctx, area[0]!);
      ctx.clip();
      await drawImageFill(ctx, fill);
      ctx.restore();
    } else if (fill.type === "linear") {
      ctx.fillStyle = vectorStyle(ctx, fill);
      fillPaths(ctx, area);
    } else {
      ctx.fillStyle = addStops(fill.type === "radial" ? ctx.createRadialGradient(0.5, 0.5, 0, 0.5, 0.5, 0.5) : ctx.createConicGradient(0, 0.5, 0.5), fill.stops);
      fillPaths(ctx, area, fill.matrix);
    }
  };

  /** Stand-in for text Figma gave no outlines for: an installed font, wrapped at the box width. */
  const drawTypedText = (ctx: CanvasRenderingContext2D, t: TextModel) => {
    const layout = layoutText(t);
    ctx.save();
    ctx.transform(...t.matrix);
    type Word = { text: string; run: number; width: number };
    const lines: Word[][] = [[]];
    const use = (i: number) => {
      const r = t.runs[i]!;
      const weight = /black|heavy/i.test(r.style) ? 900 : /semi|demi/i.test(r.style) ? 600 : /bold/i.test(r.style) ? 700 : 400;
      ctx.font = `${/italic|oblique/i.test(r.style) ? "italic " : ""}${weight} ${r.size}px "${r.family}", sans-serif`;
      ctx.fillStyle = css(r.color);
    };
    const width = (line: Word[]) => line.reduce((s, w) => s + w.width, 0);
    t.runs.forEach((r, i) => {
      use(i);
      const source = r.caps === "normal" ? r.text : r.text.toUpperCase();
      for (const part of source.split(/(\n|\u2028|\s+)/)) {
        if (part === "\n" || part === "\u2028") {
          lines.push([]);
          continue;
        }
        if (!part) continue;
        const word = { text: part, run: i, width: ctx.measureText(part).width };
        const line = lines[lines.length - 1]!;
        if (t.box && line.length && part.trim() && width(line) + word.width > t.w + 0.5) lines.push([word]);
        else line.push(word);
      }
    });
    lines.forEach((line, n) => {
      const spare = t.w - width(line);
      let x = t.align === "CENTER" ? spare / 2 : t.align === "RIGHT" ? spare : 0;
      for (const w of line) {
        use(w.run);
        ctx.fillText(w.text, x, layout.baseline + n * layout.lineHeight);
        x += w.width;
      }
    });
    ctx.restore();
  };

  /** One layer's own pixels; null if it has none. The PSD keeps `overlays` out of them, as layer styles. */
  const paint = async (l: LayerModel, overlays = false): Promise<Surface | null> => {
    if (l.kind === "group") return null;
    if (l.kind === "png") return placedSurface(l.png);
    if (l.kind === "text") {
      const glyphs = parseOutline(l.glyphs);
      const drawn = pathBounds(glyphs);
      const box = drawn ?? textBox(l);
      const s = surface(box);
      if (!s) return null;
      if (!drawn) drawTypedText(s.ctx, l);
      else {
        s.ctx.fillStyle = css(l.runs[0]?.color ?? { r: 0, g: 0, b: 0 });
        fillPaths(s.ctx, glyphs);
      }
      return s;
    }
    const paths = parseOutline(l.outline);
    const box = layerBox(l);
    const s = surface(box);
    if (!s || !box) return null;
    if (l.kind === "pixels") await drawPixelFill(s, paths, l.fill);
    else {
      if (l.fill) {
        s.ctx.fillStyle = vectorStyle(s.ctx, l.fill);
        fillPaths(s.ctx, paths);
      }
      for (const o of overlays ? l.overlays ?? [] : []) {
        s.ctx.globalAlpha = o.opacity;
        s.ctx.fillStyle = vectorStyle(s.ctx, o.fill);
        fillPaths(s.ctx, paths);
        s.ctx.globalAlpha = 1;
      }
      if (l.stroke) drawStroke(s, box, paths, l.stroke);
    }
    return s;
  };

  /** What Photoshop's Fill setting and Stroke layer style add to a shape; the PSD keeps them out of its pixels. */
  const styled = (l: LayerModel): LayerModel => {
    if (l.kind !== "shape" || !(l.stroke || l.edge || l.overlays)) return l;
    const by = l.fillOpacity ?? 1, stroke = l.edge ?? l.stroke, { fill } = l;
    const faded: ShapeFill | undefined = !fill || by === 1 ? fill
      : fill.type === "solid" ? { ...fill, alpha: (fill.alpha ?? 1) * by } : { ...fill, stops: fill.stops.map((s) => ({ ...s, alpha: s.alpha * by })) };
    return { ...l, ...(faded ? { fill: faded } : {}), ...(stroke ? { stroke } : {}), fillOpacity: 1 };
  };

  /** Flattens layers onto a surface. Used for masks, and for the document if Figma gave no image. */
  const compose = async (target: Surface, layers: LayerModel[]) => {
    const { width, height } = target.canvas;
    const area: Box = { x0: target.left, y0: target.top, x1: target.left + width, y1: target.top + height };
    const keep = (s: Surface, by: Surface) => stamp(s, by, "destination-in");
    for (const layer of layers) {
      if (!layer.visible) continue;
      const l = styled(layer);
      let s: Surface | null;
      if (l.kind === "group") {
        s = surface(area)!;
        await compose(s, l.children);
      } else s = await paint(l, true);
      if (!s) continue;
      if (l.kind === "pixels" || (l.kind === "group" && l.clip)) {
        const shape = surface({ x0: s.left, y0: s.top, x1: s.left + s.canvas.width, y1: s.top + s.canvas.height })!;
        shape.ctx.fillStyle = "#000";
        fillPaths(shape.ctx, parseOutline(l.kind === "pixels" ? l.outline : l.clip!));
        keep(s, shape);
      }
      if (l.kind === "group" && l.mask) {
        const m = await mask(l.mask);
        const holder = surface(area)!;
        if (m) {
          const alpha = surface({ x0: m.left, y0: m.top, x1: m.left + m.width, y1: m.top + m.height })!;
          const data = alpha.ctx.createImageData(m.width, m.height);
          for (let i = 0; i < m.data.length; i += 4) data.data[i + 3] = m.data[i]!;
          alpha.ctx.putImageData(data, 0, 0);
          holder.ctx.drawImage(alpha.canvas, alpha.left, alpha.top);
          keep(s, holder);
        }
      }
      const blend = BLEND[l.blend as keyof typeof BLEND] ?? "normal";
      const mode = { "pass through": "source-over", normal: "source-over", "linear dodge": "lighter", "linear burn": "multiply" }[blend as string] ?? blend.replace(" ", "-");
      stamp(target, s, mode as GlobalCompositeOperation, l.opacity * (l.fillOpacity ?? 1));
    }
  };

  /** Mask pixels: white shows, black hides. Null when neither source draws anything. */
  const mask = async (m: MaskModel): Promise<Pixels | null> => {
    let p: Pixels | null = null;
    if (m.png) {
      const s = await placedSurface(m.png).catch(() => null);
      if (s) p = read(s);
    }
    if (!p || isBlank(p.data)) {
      const s = surface(m.layers.map(layerBox).reduce(union, null));
      if (!s) return null;
      await compose(s, m.layers);
      p = read(s);
    }
    if (isBlank(p.data)) return null;
    const d = p.data;
    for (let i = 0; i < d.length; i += 4) {
      const light = m.luminance ? (0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!) / 255 : 1;
      d[i] = d[i + 1] = d[i + 2] = Math.round(d[i + 3]! * light);
      d[i + 3] = 255;
    }
    return p;
  };

  const documentSurface = () => surface({ x0: 0, y0: 0, x1: doc.width, y1: doc.height })!;

  return { paint, compose, mask, read, drawPlaced, documentSurface };
}

export async function paintDocument(doc: DocModel, env: CanvasEnv, images: ReadonlyMap<string, Uint8Array>, warn: (w: Warning) => void): Promise<Painted> {
  const painter = createPainter(env, doc, images);
  const layers: Painted["layers"] = new Map();
  const masks: Painted["masks"] = new Map();
  const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const walk = async (list: LayerModel[]) => {
    for (const l of list) {
      try {
        if (l.kind === "group") {
          if (l.mask) {
            const m = await painter.mask(l.mask);
            if (m) masks.set(l.mask, m);
            else warn({ layer: l.name, text: "its mask could not be read, so nothing is masked" });
          }
        } else {
          const s = await painter.paint(l);
          if (s) layers.set(l, painter.read(s));
        }
      } catch (e) {
        warn({ layer: l.name, text: `${l.kind === "png" || l.kind === "pixels" ? "left out" : "has no preview"}: ${reason(e)}` });
      }
      if (l.kind === "group") await walk(l.children);
    }
  };
  await walk(doc.layers);

  let composite: Pixels | null = null;
  if (doc.composite) {
    try {
      const s = painter.documentSurface();
      await painter.drawPlaced(s.ctx, doc.composite);
      composite = painter.read(s);
    } catch {
      composite = null;
    }
  }
  if (!composite || isBlank(composite.data)) {
    const s = painter.documentSurface();
    try {
      await painter.compose(s, doc.layers);
    } catch (e) {
      warn({ layer: doc.name, text: `the file's preview image is incomplete: ${reason(e)}` });
    }
    composite = painter.read(s);
  }
  return { layers, masks, composite };
}
