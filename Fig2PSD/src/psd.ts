// Turns the document model plus its painted pixels into an ag-psd tree, and writes the file.
// No DOM and no canvas in here.

import { type BlendMode, type Layer, type LayerEffectGradientOverlay, type LayerEffectShadow, type LayerEffectStroke, type Psd, type RGB, type UnitsValue, type VectorContent, writePsdUint8Array } from "ag-psd";
import { BLEND } from "./model";
import type { DocModel, EffectModel, GradientStop, LayerModel, OverlayModel, RGB01, ShapeFill, StrokeModel, TextRun, Warning } from "./model";
import type { Painted, Pixels } from "./paint";
import { fitDashes, isPlainRect, parseOutline, pathBounds, shapeFromPath, toBezierPaths, type Box, type ParsedPath } from "./paths";
import { EVEN_GRADIENT, GRADIENT_PLACEMENT, TRANSLUCENT_STROKE, gradientAngle, gradientSpan, gradientStrokeBox, liveOrigin, radialPlacement, shadowToPhotoshop } from "./photoshop";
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
type Radial = Extract<ShapeFill, { type: "radial" }>;
type Placement = { style: "linear" | "radial"; angle: number; scale?: number; offset?: { x: number; y: number } };

/** Photoshop's gradient settings for stops that are already placed on its line. */
const gradientContent = (placement: Placement, stops: GradientStop[]) => ({
  type: "solid" as const,
  name: "Custom",
  ...GRADIENT_PLACEMENT,
  ...placement,
  dither: false,
  reverse: false,
  smoothness: EVEN_GRADIENT.smoothness,
  colorStops: stops.map((s) => ({ color: rgb(s.color), location: s.position * EVEN_GRADIENT.locations, midpoint: 0.5 })),
  opacityStops: stops.map((s) => ({ opacity: s.alpha, location: s.position * EVEN_GRADIENT.locations, midpoint: 0.5 })),
});
type Gradient = ReturnType<typeof gradientContent>;

/** The stops between two places on a gradient, which become the new 0 and 1. */
function between(stops: GradientStop[], start: number, end: number): GradientStop[] {
  const sorted = [...stops].sort((a, b) => a.position - b.position);
  const inside = sorted.filter((s) => s.position > start + 1e-6 && s.position < end - 1e-6);
  return [sample(sorted, start), ...inside, sample(sorted, end)].map((s) => ({ ...s, position: (s.position - start) / (end - start) }));
}

/** One colour. Photoshop's plain colours have no opacity, so a see-through one is a gradient between two equal stops. */
const colorContent = (color: RGB01, alpha: number): VectorContent =>
  alpha >= 1 ? { type: "color", color: rgb(color) } : evenGradient(color, alpha);
const evenGradient = (color: RGB01, alpha: number): Gradient => gradientContent({ style: "linear", angle: 0 }, [{ position: 0, color, alpha }, { position: 1, color, alpha }]);

/** Null for a shape with no area. Past the shape's furthest corner nothing shows, so the gradient ends there at the latest. */
function toRadial(fill: Radial, box: Box): Gradient | null {
  const w = box.x1 - box.x0, h = box.y1 - box.y0, { centre, radius, stops } = fill;
  if (!(w > 1e-6) || !(h > 1e-6) || !(radius > 1e-6) || !stops.length) return null;
  const reach = Math.hypot(Math.max(centre.x - box.x0, box.x1 - centre.x), Math.max(centre.y - box.y0, box.y1 - centre.y));
  const end = Math.min(1, reach / radius);
  const offset = { x: (centre.x - (box.x0 + box.x1) / 2) / w, y: (centre.y - (box.y0 + box.y1) / 2) / h };
  return gradientContent({ style: "radial", ...radialPlacement(w, h, radius * end), offset }, between(stops, 0, end));
}

const toGradient = (fill: Linear | Radial, box: Box): Gradient | null => (fill.type === "radial" ? toRadial(fill, box) : toLinear(fill, box));

/**
 * Null when the gradient can't be laid onto Photoshop's line (no length, or a shape with no area).
 * Photoshop's own line is too short for a diagonal gradient's far corners, so Scale makes it reach all stops that show.
 */
function toLinear(fill: Linear, box: Box): Gradient | null {
  const dx = fill.to.x - fill.from.x, dy = fill.to.y - fill.from.y, length = Math.hypot(dx, dy);
  const span = gradientSpan(box.x1 - box.x0, box.y1 - box.y0, dx, dy);
  if (!(length > 1e-6) || !(span > 1e-6) || !isFinite(span) || !fill.stops.length) return null;
  const ux = dx / length, uy = dy / length;
  // Where Photoshop's line begins, measured along the gradient from Figma's first handle.
  const centre = ((box.x0 + box.x1) / 2 - fill.from.x) * ux + ((box.y0 + box.y1) / 2 - fill.from.y) * uy;
  const corner = ((box.x1 - box.x0) * Math.abs(ux) + (box.y1 - box.y0) * Math.abs(uy)) / 2;
  const furthest = Math.max(...fill.stops.map((s) => Math.abs(s.position * length - centre)));
  const half = Math.max(span / 2, Math.min(corner, furthest));
  return gradientContent({ style: "linear", angle: gradientAngle(dx, dy), scale: (2 * half) / span }, between(fill.stops, (centre - half) / length, (centre + half) / length));
}

// ---- Strokes and effects --------------------------------------------------------------------

const alignOf = (s: StrokeModel) => ({ INSIDE: "inside", CENTER: "center", OUTSIDE: "outside" } as const)[s.align];

/** `box` is the path's own, without the stroke. */
function vectorStroke(s: StrokeModel, filled: boolean, box: Box, paths: ParsedPath[]): Layer["vectorStroke"] {
  const fit = fitDashes(paths, s.dashes);
  // The opacity goes into the stops or into the stroke's own setting, never into both.
  const inStops = TRANSLUCENT_STROKE === "gradient";
  const alpha = inStops ? s.opacity : 1;
  const gradient = s.gradient && toGradient({ ...s.gradient, stops: s.gradient.stops.map((g) => ({ ...g, alpha: g.alpha * alpha })) }, gradientStrokeBox(box, s));
  return {
    strokeEnabled: true,
    fillEnabled: filled,
    lineWidth: px(s.width),
    lineDashOffset: { units: "Points", value: fit.offset },
    miterLimit: s.miterLimit,
    lineCapType: ({ NONE: "butt", ROUND: "round", SQUARE: "square" } as const)[s.cap],
    lineJoinType: ({ MITER: "miter", BEVEL: "bevel", ROUND: "round" } as const)[s.join],
    lineAlignment: alignOf(s),
    scaleLock: false,
    strokeAdjust: false,
    // Photoshop counts dashes in stroke widths.
    lineDashSet: fit.dashes.map((d) => ({ units: "None" as const, value: d / s.width })),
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
    // Left out, ag-psd writes an empty curve and Photoshop calls the layer's settings invalid.
    contour: { name: "Linear", curve: [{ x: 0, y: 0 }, { x: 255, y: 255 }] },
    ...(e.kind === "drop" ? { layerConceals: !e.behind } : {}),
  };
}

/** Always a gradient, even for one colour: Photoshop puts Color Overlays above all gradients, whatever their order. */
function overlay({ fill, opacity }: OverlayModel, box: Box): LayerEffectGradientOverlay | null {
  const g = fill.type === "solid" ? evenGradient(fill.color, fill.alpha ?? 1) : toGradient(fill, box);
  if (!g) return null;
  const { style, angle, scale, align, offset, dither, reverse, ...gradient } = g;
  return { enabled: true, present: true, showInDialog: true, blendMode: "normal", opacity, type: style, angle, scale, align, dither, reverse, ...(offset ? { offset } : {}), gradient };
}

function effectsOf(l: LayerModel): Layer["effects"] {
  const drop = l.effects.filter((e) => e.kind === "drop").map(shadow);
  const inner = l.effects.filter((e) => e.kind === "inner").map(shadow);
  // Type layers have no vector stroke, so a text stroke is a Stroke layer style.
  const edges = l.kind === "text" ? l.strokes : l.kind === "shape" && l.edge ? [l.edge] : [];
  const stroke = edges.map((s): LayerEffectStroke => ({
    enabled: true, present: true, showInDialog: true, fillType: "color", blendMode: "normal",
    position: alignOf(s), size: px(s.width), color: rgb(s.color), opacity: s.opacity,
    // Lets the fill show through a see-through stroke, like Figma, instead of cutting it away.
    ...(l.kind === "shape" ? { overprint: true } : {}),
  }));
  const box = l.kind === "shape" && l.overlays ? pathBounds(parseOutline(l.outline)) : null;
  const overlays = box && l.kind === "shape" ? l.overlays!.flatMap((o) => overlay(o, box) ?? []).reverse() : [];
  if (!drop.length && !inner.length && !stroke.length && !overlays.length) return undefined;
  return { ...(overlays.length ? { gradientOverlay: overlays } : {}), ...(drop.length ? { dropShadow: drop } : {}), ...(inner.length ? { innerShadow: inner } : {}), ...(stroke.length ? { stroke } : {}) };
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
  const live = l.live && (["x0", "y0", "x1", "y1"] as const).every((k) => Math.abs(l.live!.box[k] - box[k]) <= 0.5) ? l.live : shapeFromPath(paths);
  return {
    ...layer,
    vectorMask,
    // White outside the mask's own (empty) pixels: with black, Photoshop hides the whole shape.
    ...(l.feather ? { mask: { defaultColor: 255, vectorMaskFeather: l.feather } } : {}),
    ...(live ? { vectorOrigination: { keyDescriptorList: [liveOrigin(live)] } } : {}),
    // A stroke-only shape still needs a fill colour on record; `fillEnabled` turns it off.
    vectorFill: fill ?? { type: "color", color: l.stroke ? rgb(l.stroke.color) : { r: 0, g: 0, b: 0 } },
    ...(l.stroke ? { vectorStroke: vectorStroke(l.stroke, !!fill, box, paths) } : {}),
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
