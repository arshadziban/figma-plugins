// Turns the document model plus its painted pixels into an ag-psd tree, and writes the file.
// No DOM and no canvas in here.

import { type BlendMode, type Layer, type LayerEffectShadow, type LayerEffectStroke, type Psd, type RGB, type UnitsValue, type VectorContent, writePsdUint8Array } from "ag-psd";
import { BLEND } from "./model";
import type { DocModel, EffectModel, GradientStop, LayerModel, RGB01, ShapeFill, StrokeModel, TextRun, Warning } from "./model";
import type { Painted, Pixels } from "./paint";
import { isPlainRect, parseOutline, pathBounds, toBezierPaths, type Box } from "./paths";
import { GRADIENT_PLACEMENT, TRANSLUCENT_STROKE, gradientAngle, gradientSpan, gradientStrokeBox, liveOrigin, shadowToPhotoshop } from "./photoshop";
import { toTextData } from "./text";

const rgb = (c: RGB01): RGB => ({ r: c.r * 255, g: c.g * 255, b: c.b * 255 });
const px = (value: number): UnitsValue => ({ units: "Pixels", value });
const blendOf = (figma: string): BlendMode => BLEND[figma as keyof typeof BLEND] ?? "normal";

// ---- Gradients ------------------------------------------------------------------------------

function sample(stops: GradientStop[], t: number): GradientStop {
  const next = stops.findIndex((s) => s.position >= t);
  if (next === 0) return { ...stops[0]!, position: t };
  if (next < 0) return { ...stops[stops.length - 1]!, position: t };
  const a = stops[next - 1]!, b = stops[next]!;
  const u = (t - a.position) / (b.position - a.position || 1);
  const mix = (x: number, y: number) => x + (y - x) * u;
  return { position: t, alpha: mix(a.alpha, b.alpha), color: { r: mix(a.color.r, b.color.r), g: mix(a.color.g, b.color.g), b: mix(a.color.b, b.color.b) } };
}

type Linear = Extract<ShapeFill, { type: "linear" }>;

/** Photoshop's gradient settings for stops that are already placed on its line. */
const gradientContent = (angle: number, stops: GradientStop[]): VectorContent => ({
  type: "solid",
  name: "Custom",
  style: "linear",
  angle,
  ...GRADIENT_PLACEMENT,
  dither: false,
  reverse: false,
  smoothness: 1,
  colorStops: stops.map((s) => ({ color: rgb(s.color), location: s.position, midpoint: 0.5 })),
  opacityStops: stops.map((s) => ({ opacity: s.alpha, location: s.position, midpoint: 0.5 })),
});

/** One colour. Photoshop's plain colours have no opacity, so a see-through one is a gradient between two equal stops. */
const colorContent = (color: RGB01, alpha: number): VectorContent =>
  alpha >= 1 ? { type: "color", color: rgb(color) } : gradientContent(0, [{ position: 0, color, alpha }, { position: 1, color, alpha }]);

/** Null when the gradient can't be laid onto Photoshop's line (no length, or a shape with no area). */
export function toGradient(fill: Linear, box: Box): VectorContent | null {
  const dx = fill.to.x - fill.from.x, dy = fill.to.y - fill.from.y, length = Math.hypot(dx, dy);
  const span = gradientSpan(box.x1 - box.x0, box.y1 - box.y0, dx, dy);
  if (!(length > 1e-6) || !(span > 1e-6) || !isFinite(span) || !fill.stops.length) return null;
  const ux = dx / length, uy = dy / length;
  // Where Photoshop's line begins, measured along the gradient from Figma's first handle.
  const centre = ((box.x0 + box.x1) / 2 - fill.from.x) * ux + ((box.y0 + box.y1) / 2 - fill.from.y) * uy;
  const start = (centre - span / 2) / length, end = (centre + span / 2) / length;
  const sorted = [...fill.stops].sort((a, b) => a.position - b.position);
  const inside = sorted.filter((s) => s.position > start + 1e-6 && s.position < end - 1e-6);
  const stops = [sample(sorted, start), ...inside, sample(sorted, end)].map((s) => ({ ...s, position: (s.position - start) / (end - start) }));
  return gradientContent(gradientAngle(dx, dy), stops);
}

// ---- Strokes and effects --------------------------------------------------------------------

const alignOf = (s: StrokeModel) => ({ INSIDE: "inside", CENTER: "center", OUTSIDE: "outside" } as const)[s.align];

/** `box` is the path's own, without the stroke. */
function vectorStroke(s: StrokeModel, filled: boolean, box: Box): Layer["vectorStroke"] {
  // The opacity goes into the stops or into the stroke's own setting, never into both.
  const inStops = TRANSLUCENT_STROKE === "gradient";
  const alpha = inStops ? s.opacity : 1;
  const gradient = s.gradient && toGradient({ ...s.gradient, stops: s.gradient.stops.map((g) => ({ ...g, alpha: g.alpha * alpha })) }, gradientStrokeBox(box, s));
  return {
    strokeEnabled: true,
    fillEnabled: filled,
    lineWidth: px(s.width),
    lineDashOffset: { units: "Points", value: 0 },
    miterLimit: s.miterLimit,
    lineCapType: ({ NONE: "butt", ROUND: "round", SQUARE: "square" } as const)[s.cap],
    lineJoinType: ({ MITER: "miter", BEVEL: "bevel", ROUND: "round" } as const)[s.join],
    lineAlignment: alignOf(s),
    scaleLock: false,
    strokeAdjust: false,
    // Photoshop counts dashes in stroke widths.
    lineDashSet: s.dashes.map((d) => ({ units: "None" as const, value: d / s.width })),
    blendMode: "normal",
    opacity: inStops ? 1 : s.opacity,
    content: gradient ?? colorContent(s.color, alpha),
    resolution: 72,
  };
}

function shadow(e: EffectModel): LayerEffectShadow {
  const s = shadowToPhotoshop(e);
  return {
    enabled: true,
    present: true,
    showInDialog: true,
    blendMode: blendOf(e.blend),
    color: rgb(e.color),
    opacity: e.opacity,
    angle: s.angle,
    useGlobalLight: s.useGlobalLight,
    distance: px(s.distance),
    size: px(s.size),
    choke: px(s.choke),
    antialiased: false,
    ...(e.kind === "drop" ? { layerConceals: !e.behind } : {}),
  };
}

function effectsOf(l: LayerModel): Layer["effects"] {
  const drop = l.effects.filter((e) => e.kind === "drop").map(shadow);
  const inner = l.effects.filter((e) => e.kind === "inner").map(shadow);
  // Type layers have no vector stroke, so a text stroke is a Stroke layer style.
  const stroke = l.kind !== "text" ? [] : l.strokes.map((s): LayerEffectStroke => ({
    enabled: true, present: true, showInDialog: true, fillType: "color", blendMode: "normal",
    position: alignOf(s), size: px(s.width), color: rgb(s.color), opacity: s.opacity,
  }));
  if (!drop.length && !inner.length && !stroke.length) return undefined;
  return { ...(drop.length ? { dropShadow: drop } : {}), ...(inner.length ? { innerShadow: inner } : {}), ...(stroke.length ? { stroke } : {}) };
}

// ---- Layers ---------------------------------------------------------------------------------

const place = (p: Pixels) => ({ left: p.left, top: p.top, right: p.left + p.width, bottom: p.top + p.height, imageData: { data: p.data, width: p.width, height: p.height } });

interface Output {
  painted: Painted;
  scale: number;
  psName(r: TextRun): string;
  warn(w: Warning): void;
}

/** One bad layer is left out instead of failing the file. */
function toLayers(list: LayerModel[], o: Output): Layer[] {
  return list.flatMap((l) => {
    try {
      return toLayer(l, o) ?? [];
    } catch (e) {
      o.warn({ layer: l.name, text: `left out: ${e instanceof Error ? e.message : String(e)}` });
      return [];
    }
  });
}

function toLayer(l: LayerModel, o: Output): Layer | null {
  const effects = effectsOf(l);
  const layer: Layer = {
    name: l.name,
    hidden: !l.visible,
    opacity: l.opacity,
    // Only groups can pass through.
    blendMode: l.kind !== "group" && l.blend === "PASS_THROUGH" ? "normal" : blendOf(l.blend),
    ...(l.locked ? { protected: { transparency: true, composite: true, position: true } } : {}),
    ...(effects ? { effects } : {}),
  };

  if (l.kind === "group") {
    layer.opened = false;
    layer.children = toLayers(l.children, o);
    if (l.clip) layer.vectorMask = { paths: toBezierPaths(parseOutline(l.clip)) };
    const mask = l.mask && o.painted.masks.get(l.mask);
    if (mask) layer.mask = { ...place(mask), defaultColor: 0 };
    return layer;
  }

  // Photoshop's "Fill" setting: unlike opacity, it leaves layer styles such as a text stroke alone.
  if (l.fillOpacity !== undefined) layer.fillOpacity = l.fillOpacity;
  const pixels = o.painted.layers.get(l);
  if (pixels) Object.assign(layer, place(pixels));
  if (l.kind === "png") return pixels ? layer : null;
  if (l.kind === "text") {
    layer.text = toTextData(l, o.scale, o.psName);
    return layer;
  }

  const paths = parseOutline(l.outline);
  const box = pathBounds(paths);
  if (!box) return null;
  const vectorMask = { paths: toBezierPaths(paths) };
  if (l.kind === "pixels") {
    if (!pixels) return null;
    return isPlainRect(paths) ? layer : { ...layer, vectorMask };
  }
  const fill: VectorContent | null = !l.fill ? null : l.fill.type === "solid" ? colorContent(l.fill.color, l.fill.alpha ?? 1) : toGradient(l.fill, box);
  // A gradient that can't be remapped keeps its painted pixels behind the same outline.
  if (l.fill && !fill && !l.stroke) return pixels ? { ...layer, vectorMask } : null;
  // Live settings that disagree with the path would redraw the shape somewhere else when edited.
  const live = l.live && (["x0", "y0", "x1", "y1"] as const).every((k) => Math.abs(l.live!.box[k] - box[k]) <= 0.5) ? l.live : undefined;
  return {
    ...layer,
    vectorMask,
    ...(live ? { vectorOrigination: { keyDescriptorList: [liveOrigin(live)] } } : {}),
    // A stroke-only shape still needs a fill colour on record; `fillEnabled` turns it off.
    vectorFill: fill ?? { type: "color", color: l.stroke ? rgb(l.stroke.color) : { r: 0, g: 0, b: 0 } },
    ...(l.stroke ? { vectorStroke: vectorStroke(l.stroke, !!fill, box) } : {}),
  };
}

export function toPsd(doc: DocModel, o: Output): Psd {
  return {
    width: doc.width,
    height: doc.height,
    imageData: place(o.painted.composite).imageData,
    imageResources: {
      // 72 PPI, so a point of type is a pixel.
      resolutionInfo: {
        horizontalResolution: 72, horizontalResolutionUnit: "PPI", widthUnit: "Inches",
        verticalResolution: 72, verticalResolutionUnit: "PPI", heightUnit: "Inches",
      },
    },
    children: toLayers(doc.layers, o),
  };
}

/** `noBackground` keeps an opaque bottom layer as a normal layer. */
export const writePsd = (psd: Psd): Uint8Array => writePsdUint8Array(psd, { noBackground: true });
