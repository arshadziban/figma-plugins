// Main thread: reads the selected layers and describes each one as a plain document model. The UI
// thread, which has a canvas, paints it and writes the PSD. Nothing here changes the Figma document.

import { BLEND } from "./model";
import type {
  DocModel, EffectModel, FontSample, GradientStop, GroupModel, LayerModel, Mat, MaskModel, Outline, PathData, PixelModel, Placed, PngModel,
  ShapeModel, StrokeModel, TextModel, TextRun, ToMain, ToUI, Warning,
} from "./model";
import { apply, invert, mul, roundedRect } from "./paths";
import { MAX_GROUP_DEPTH, MAX_PIXELS, MAX_SIDE } from "./photoshop";

figma.showUI(__html__, { width: 360, height: 480, title: "Fig2PSD", themeColors: true });

const reason = (e: unknown): string => (e as Error | undefined)?.message || String(e);
const post = (m: ToUI) => figma.ui.postMessage(m);

// Node types differ in which of these they have, so read them through one loose view.
type Node = SceneNode & {
  children?: readonly SceneNode[];
  fills?: readonly Paint[] | typeof figma.mixed;
  strokes?: readonly Paint[];
  effects?: readonly Effect[];
  fillGeometry?: VectorPaths;
  strokeGeometry?: VectorPaths;
  vectorPaths?: VectorPaths;
  clipsContent?: boolean;
  isMask?: boolean;
  maskType?: MaskType;
  opacity?: number;
  blendMode?: BlendMode;
  absoluteRenderBounds?: Rect | null;
} & Record<string, any>;

const CONTAINERS = new Set(["FRAME", "GROUP", "COMPONENT", "COMPONENT_SET", "INSTANCE", "SECTION", "SLOT"]);
const SHAPES = new Set(["RECTANGLE", "ELLIPSE", "POLYGON", "STAR", "VECTOR", "LINE", "BOOLEAN_OPERATION"]);
const isFrame = (n: Node) => CONTAINERS.has(n.type) && n.type !== "GROUP";

function textNodesIn(node: Node): TextNode[] {
  if (node.type === "TEXT") return [node as unknown as TextNode];
  return "findAllWithCriteria" in node ? (node as unknown as ChildrenMixin).findAllWithCriteria({ types: ["TEXT"] }) : [];
}

const exportable = (n: SceneNode): boolean => typeof n.exportAsync === "function";

function selectionInfo() {
  post({
    type: "selection",
    nodes: figma.currentPage.selection.filter(exportable).map((n) => ({
      id: n.id, name: n.name, type: n.type, width: Math.round(n.width), height: Math.round(n.height), textCount: textNodesIn(n as Node).length,
    })),
  });
}

// ---- Fonts ----------------------------------------------------------------------------------

const fontKey = (font: FontName, weight: number) => `${font.family}|${font.style}|${weight}`;
const isItalic = (style: string) => /italic|oblique/i.test(style);

interface UsedFont extends Omit<FontSample, "pdf"> {
  sample: TextNode | null;
  score: number;
}

/** The fonts of the live text that was really exported, so not of layers left out or turned into images. */
const fontsIn = (layers: LayerModel[]): string[] =>
  layers.flatMap((l) => (l.kind === "group" ? fontsIn(l.children) : l.kind === "text" ? l.runs.map((r) => r.fontKey) : []));

/** Every wanted font, plus the best text layer to sample it from (one Figma can export, ideally using only that font). */
function collectFonts(node: Node, wanted: Set<string>): UsedFont[] {
  const fonts = new Map<string, UsedFont>();
  for (const t of textNodesIn(node)) {
    let segments;
    try {
      segments = t.getStyledTextSegments(["fontName", "fontWeight"]);
    } catch {
      continue;
    }
    const keys = new Set<string>();
    for (const s of segments) {
      const key = fontKey(s.fontName, s.fontWeight);
      keys.add(key);
      if (wanted.has(key) && !fonts.has(key)) {
        fonts.set(key, { key, family: s.fontName.family, style: s.fontName.style, italic: isItalic(s.fontName.style), sample: null, score: -1 });
      }
    }
    // No render bounds: hidden, by itself or by a parent, and then it has no PDF to read.
    const score = (t.absoluteRenderBounds ? 2 : 0) + (keys.size === 1 ? 1 : 0);
    for (const key of keys) {
      const f = fonts.get(key);
      if (f && score > f.score) {
        f.sample = t;
        f.score = score;
      }
    }
  }
  return [...fonts.values()];
}

/** Figma's PDF export embeds each font under its real PostScript name, which the UI reads. */
async function samplePdfs(fonts: UsedFont[], onProgress?: (done: number, total: number) => void): Promise<FontSample[]> {
  const cache = new Map<string, Uint8Array | null>();
  const out: FontSample[] = [];
  const total = fonts.length;
  for (let i = 0; i < total; i++) {
    const { key, family, style, italic, sample } = fonts[i]!;
    if (sample && !cache.has(sample.id)) cache.set(sample.id, await sample.exportAsync({ format: "PDF" }).catch(() => null));
    out.push({ key, family, style, italic, pdf: sample ? cache.get(sample.id) ?? null : null });
    onProgress?.(i + 1, total);
  }
  return out;
}

// ---- Clipping -------------------------------------------------------------------------------

/**
 * Everything a node can paint, NOT cut by ancestor clips (absoluteRenderBounds already is).
 * `space` takes page coordinates to the ones the box is measured in.
 */
function paintBox(n: Node, space: Mat): { x0: number; y0: number; x1: number; y1: number } | null {
  if (!n.absoluteBoundingBox) return null;
  const m = mul(space, toMat(n.absoluteTransform));
  const corners = [apply(m, 0, 0), apply(m, n.width, 0), apply(m, n.width, n.height), apply(m, 0, n.height)];
  const xs = corners.map((p) => p.x), ys = corners.map((p) => p.y);
  let grow = 0;
  if (n.strokes?.length && n.strokeAlign !== "INSIDE" && typeof n.strokeWeight === "number") grow = n.strokeAlign === "CENTER" ? n.strokeWeight / 2 : n.strokeWeight;
  for (const e of (n.effects ?? []) as readonly any[]) {
    if (e.visible === false || e.type === "BACKGROUND_BLUR") continue;
    const off = e.offset ? Math.max(Math.abs(e.offset.x), Math.abs(e.offset.y)) : 0;
    grow = Math.max(grow, (e.radius || 0) * 1.5 + off + Math.max(0, e.spread || 0));
  }
  let box = { x0: Math.min(...xs) - grow, y0: Math.min(...ys) - grow, x1: Math.max(...xs) + grow, y1: Math.max(...ys) + grow };
  if (n.children && !n.clipsContent) {
    for (const c of n.children) {
      const b = c.visible ? paintBox(c as Node, space) : null;
      if (b) box = { x0: Math.min(box.x0, b.x0), y0: Math.min(box.y0, b.y0), x1: Math.max(box.x1, b.x1), y1: Math.max(box.y1, b.y1) };
    }
  }
  return box;
}

/** Top left, top right, bottom right, bottom left. */
function cornerRadii(n: Node): [number, number, number, number] {
  if (typeof n.cornerRadius === "number") return [n.cornerRadius, n.cornerRadius, n.cornerRadius, n.cornerRadius];
  return [n.topLeftRadius || 0, n.topRightRadius || 0, n.bottomRightRadius || 0, n.bottomLeftRadius || 0];
}

/** Turned or skewed, so its edges are not upright. Quarter turns and flips are upright. */
function tilted(n: Node): boolean {
  const [a, b, c, d] = toMat(n.absoluteTransform).map((v) => Math.abs(v) < 1e-4);
  return !((b && c) || (a && d));
}

/**
 * Does this frame's clipping hide anything? `edges: false` only looks at the rounded corners.
 * Measured in the frame's own space: a tilted frame's upright bounds are larger than the frame.
 */
function clipNeeded(frame: Node, edges = true): boolean {
  if (!frame.clipsContent || !frame.children) return false;
  const space = invert(toMat(frame.absoluteTransform));
  if (!space) return false;
  const r = Math.max(0, ...cornerRadii(frame));
  const e = 0.01, right = frame.width, bottom = frame.height;
  for (const c of frame.children) {
    const b = c.visible ? paintBox(c as Node, space) : null;
    if (!b) continue;
    if (edges && (b.x0 < -e || b.y0 < -e || b.x1 > right + e || b.y1 > bottom + e)) return true;
    if (r > 0) {
      for (const [cx, cy] of [[0, 0], [right - r, 0], [0, bottom - r], [right - r, bottom - r]] as const) {
        if (b.x0 < cx + r && b.x1 > cx && b.y0 < cy + r && b.y1 > cy) return true;
      }
    }
  }
  return false;
}

// ---- Conversion -----------------------------------------------------------------------------

interface Context {
  scale: number;
  origin: { x: number; y: number };
  includeHidden: boolean;
  images: Map<string, Uint8Array>; // new in this document
  sentImages: ReadonlySet<string>; // already sent with an earlier one
  warn(node: { name: string }, text: string): void;
}

const VISIBLE_PAINT = (p: Paint) => p.visible !== false && (p.opacity ?? 1) > 0;
const isShadow = (e: Effect): e is DropShadowEffect | InnerShadowEffect => (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW") && e.blendMode in BLEND;
const activeEffects = (n: Node) => (n.effects ?? []).filter((e) => e.visible !== false);

function documentMatrix(n: Node, c: Context): Mat {
  const t = n.absoluteTransform as Transform, s = c.scale;
  return [t[0][0] * s, t[1][0] * s, t[0][1] * s, t[1][1] * s, (t[0][2] - c.origin.x) * s, (t[1][2] - c.origin.y) * s];
}

const toMat = (t: Transform): Mat => [t[0][0], t[1][0], t[0][1], t[1][1], t[0][2], t[1][2]];
const toPaths = (v: VectorPaths | undefined): PathData[] =>
  (v ?? []).filter((p) => p.data).map((p) => ({ data: p.data, rule: p.windingRule === "EVENODD" ? "EVENODD" : "NONZERO" }));

/** A node's own outline. Figma can leave `fillGeometry` empty, so box-shaped layers have a stand-in. */
function shapePaths(n: Node): PathData[] {
  const own = toPaths(n.fillGeometry);
  if (own.length) return own;
  if (n.type === "RECTANGLE" || isFrame(n)) return [roundedRect(n.width, n.height, cornerRadii(n))];
  if (n.type === "VECTOR") return toPaths(n.vectorPaths);
  return [];
}

function readEffects(n: Node, c: Context): EffectModel[] {
  return activeEffects(n).filter(isShadow).map((e) => {
    if ((e.spread ?? 0) < 0) c.warn(n, "negative shadow spread has no Photoshop equivalent and was set to 0");
    return {
      kind: e.type === "DROP_SHADOW" ? "drop" : "inner", color: { r: e.color.r, g: e.color.g, b: e.color.b }, opacity: e.color.a,
      x: e.offset.x * c.scale, y: e.offset.y * c.scale, blur: e.radius * c.scale, spread: (e.spread ?? 0) * c.scale,
      blend: e.blendMode, behind: e.type === "DROP_SHADOW" && e.showShadowBehindNode === true,
    };
  });
}

interface Look {
  name: string;
  visible: boolean;
  locked: boolean;
  opacity: number;
  blend: string;
  effects: EffectModel[];
}

/** A node's own settings. */
function base(n: Node, c: Context): Look {
  const blend: string = n.blendMode ?? "PASS_THROUGH";
  if (!(blend in BLEND)) c.warn(n, `blend mode ${blend} became Normal`);
  return {
    name: n.name, visible: n.visible, locked: !!n.locked, opacity: n.opacity ?? 1,
    blend: blend in BLEND ? blend : "NORMAL", effects: readEffects(n, c),
  };
}

/** A layer that lives inside the one it came from, so it carries none of the node's own settings. */
const part = (name: string, opacity = 1, blend = "NORMAL"): Look => ({ name, visible: true, locked: false, opacity, blend, effects: [] });

/** Figma's own picture of a node. Null for anything hidden, which Figma can't export. */
async function render(n: Node, c: Context): Promise<Placed | null> {
  const rb = n.absoluteRenderBounds;
  if (!rb || !rb.width || !rb.height) return null;
  const bytes = await n.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: c.scale } });
  return { bytes, x: (rb.x - c.origin.x) * c.scale, y: (rb.y - c.origin.y) * c.scale, w: rb.width * c.scale, h: rb.height * c.scale };
}

/** The whole node as one image layer. Opacity and effects are in the pixels already; blending is not. */
async function asImage(n: Node, c: Context, why: string): Promise<PngModel | null> {
  const png = await render(n, c).catch(() => null);
  if (!png) return null;
  c.warn(n, `became an image: ${why}`);
  return { ...part(n.name, 1, n.blendMode && n.blendMode in BLEND ? n.blendMode : "NORMAL"), visible: n.visible, locked: !!n.locked, kind: "png", png };
}

const gradientStops = (p: GradientPaint): GradientStop[] =>
  p.gradientStops.map((s) => ({ position: s.position, color: { r: s.color.r, g: s.color.g, b: s.color.b }, alpha: s.color.a }));

/** An image fill with exposure, contrast or other adjustments. */
const adjusted = (p: ImagePaint) => Object.values(p.filters ?? {}).some((v) => v);
const readable = (type: string) => type.toLowerCase().replace(/_/g, " ");
const paintName = (p: Paint) => (p.type === "IMAGE" && adjusted(p) ? "adjusted image" : readable(p.type));

/** One paint on one outline; null when only Figma can draw it. */
async function paintLayer(p: Paint, name: string, outline: Outline, n: Node, c: Context): Promise<ShapeModel | PixelModel | null> {
  const look = part(name, p.opacity ?? 1, p.blendMode && p.blendMode in BLEND ? p.blendMode : "NORMAL");
  if (p.type === "SOLID") return { ...look, kind: "shape", outline, fill: { type: "solid", color: { r: p.color.r, g: p.color.g, b: p.color.b } } };
  const matrix = documentMatrix(n, c);
  if (p.type === "GRADIENT_LINEAR" || p.type === "GRADIENT_RADIAL" || p.type === "GRADIENT_ANGULAR") {
    const back = invert(toMat(p.gradientTransform));
    // Figma's gradient space, through the node's 0-1 space and its size, to document pixels.
    const g = back && mul(matrix, mul([n.width, 0, 0, n.height, 0, 0], back));
    const stops = gradientStops(p);
    if (p.type !== "GRADIENT_LINEAR") return g && { ...look, kind: "pixels", outline, fill: { type: p.type === "GRADIENT_RADIAL" ? "radial" : "angular", matrix: g, stops } };
    const inverse = g && invert(g);
    if (!g || !inverse) return null;
    // The gradient's value is inverse's x, so it grows along (ix, iy), square to its colour bands.
    const ix = inverse[0], iy = inverse[2], steep = ix * ix + iy * iy;
    const from = apply(g, 0, 0.5);
    return { ...look, kind: "shape", outline, fill: { type: "linear", from, to: { x: from.x + ix / steep, y: from.y + iy / steep }, stops } };
  }
  if (p.type !== "IMAGE" || !p.imageHash) return null;
  if (adjusted(p)) return null;
  if (!c.sentImages.has(p.imageHash) && !c.images.has(p.imageHash)) {
    const bytes = await figma.getImageByHash(p.imageHash)?.getBytesAsync();
    if (!bytes) return null;
    c.images.set(p.imageHash, bytes);
  }
  return {
    ...look, kind: "pixels", outline,
    fill: {
      type: "image", hash: p.imageHash, mode: p.scaleMode, w: n.width, h: n.height, matrix,
      crop: p.imageTransform && toMat(p.imageTransform), tileScale: p.scalingFactor || 1, rotation: p.scaleMode === "CROP" ? 0 : p.rotation ?? 0,
    },
  };
}

/** Stroke settings Photoshop can hold, or null if the stroke has to be written as a filled outline. */
function simpleStroke(n: Node, p: Paint, c: Context): StrokeModel | null {
  if (p.type !== "SOLID" || (p.blendMode && p.blendMode !== "NORMAL")) return null;
  if (typeof n.strokeWeight !== "number" || typeof n.strokeJoin !== "string") return null;
  if (n.variableWidthStrokeProperties || (n.complexStrokeProperties && n.complexStrokeProperties.type !== "BASIC")) return null;
  const cap = n.strokeCap ?? "NONE";
  if (cap !== "NONE" && cap !== "ROUND" && cap !== "SQUARE") return null;
  return {
    color: { r: p.color.r, g: p.color.g, b: p.color.b }, opacity: p.opacity ?? 1, width: n.strokeWeight * c.scale, align: n.strokeAlign ?? "CENTER",
    cap, join: n.strokeJoin as StrokeModel["join"], miterLimit: n.strokeMiterLimit ?? 4, dashes: (n.dashPattern ?? []).map((d: number) => d * c.scale),
  };
}

/** The line a stroke follows, when that is not the fill outline; null if only Figma's outline will do. */
function strokePaths(n: Node): { paths: PathData[]; open: boolean } | null {
  if (n.type === "LINE") return n.strokeAlign === "CENTER" ? { paths: [{ data: `M 0 0 L ${n.width} 0`, rule: "NONZERO" }], open: true } : null;
  const raw = n.type === "VECTOR" ? toPaths(n.vectorPaths) : [];
  const open = raw.some((p) => (p.data.match(/M/g) ?? []).length > (p.data.match(/Z/g) ?? []).length);
  if (open) return n.cornerRadius ? null : { paths: raw, open };
  const paths = shapePaths(n);
  return paths.length ? { paths, open: false } : null;
}

interface PaintParts {
  fills: LayerModel[];
  strokes: LayerModel[];
  unsupported: string | null; // why some of it needs Figma's own rendering
}

/** The layers a node's own fills and strokes need, bottom to top. */
async function paintParts(n: Node, c: Context): Promise<PaintParts> {
  const out: PaintParts = { fills: [], strokes: [], unsupported: null };
  const matrix = documentMatrix(n, c);
  if (n.fills && !Array.isArray(n.fills)) out.unsupported = "its regions have different fills";
  const fills = Array.isArray(n.fills) ? (n.fills as Paint[]).filter(VISIBLE_PAINT) : [];
  const outline: Outline = { paths: shapePaths(n), matrix };
  if (outline.paths.length) {
    for (const [i, p] of fills.entries()) {
      const layer = await paintLayer(p, fills.length > 1 ? `Fill ${i + 1}` : "Fill", outline, n, c);
      if (layer) out.fills.push(layer);
      else out.unsupported = `${paintName(p)} fill`;
    }
  }

  const strokes = (n.strokes ?? []).filter(VISIBLE_PAINT);
  if (n.strokeWeight === 0) return out;
  const along = strokePaths(n);
  for (const [i, p] of strokes.entries()) {
    const name = strokes.length > 1 ? `Stroke ${i + 1}` : "Stroke";
    const simple = simpleStroke(n, p, c);
    if (simple && along) {
      if (along.open) simple.align = "CENTER";
      out.strokes.push({ ...part(name), kind: "shape", outline: { paths: along.paths, matrix }, stroke: simple });
      continue;
    }
    const outlined: Outline = { paths: toPaths(n.strokeGeometry), matrix };
    if (!outlined.paths.length) continue; // e.g. every side set to 0
    const layer = await paintLayer(p, name, outlined, n, c);
    if (layer) out.strokes.push(layer);
    else out.unsupported = `${paintName(p)} stroke`;
  }

  // One fill and one simple stroke on the same outline is one Photoshop shape.
  const fill = out.fills[0], stroke = out.strokes[0];
  if (!out.unsupported && out.fills.length === 1 && out.strokes.length === 1 && fill?.kind === "shape" && stroke?.kind === "shape" && stroke.stroke && !along?.open && !n.clipsContent) {
    // The layer's opacity also fades its stroke, so the stroke makes up the difference.
    const opacity = stroke.stroke.opacity / fill.opacity;
    if (opacity <= 1 && fill.blend === "NORMAL") {
      out.fills = [{ ...fill, stroke: { ...stroke.stroke, opacity } }];
      out.strokes = [];
    }
  }
  return out;
}

/** Puts a node's own settings on the one layer that stands for it. */
function merge(layer: LayerModel, own: Look): LayerModel {
  const plain = own.blend === "PASS_THROUGH" || own.blend === "NORMAL";
  return { ...layer, ...own, opacity: own.opacity * layer.opacity, blend: plain ? layer.blend : own.blend };
}

/**
 * Wraps layers in a group, or past the depth limit moves them up into the parent. That only works
 * for a group with no look of its own; returns null if it has one.
 */
function group(own: Look, children: LayerModel[], depth: number, n: Node, c: Context, extra: Pick<GroupModel, "clip" | "mask"> = {}): LayerModel[] | null {
  if (depth < MAX_GROUP_DEPTH) return [{ ...own, kind: "group", children, ...extra }];
  const plain = own.opacity === 1 && (own.blend === "PASS_THROUGH" || own.blend === "NORMAL") && !own.effects.length && !extra.clip && !extra.mask;
  if (!plain) return null;
  c.warn(n, `is nested more than ${MAX_GROUP_DEPTH} groups deep, so its layers moved up into the parent group`);
  return children.map((l) => ({ ...l, visible: l.visible && own.visible, locked: l.locked || own.locked }));
}

const tooDeep = `it is nested more than ${MAX_GROUP_DEPTH} groups deep`;

async function convertShape(n: Node, depth: number, c: Context): Promise<LayerModel[]> {
  const { fills, strokes, unsupported } = await paintParts(n, c);
  if (unsupported) {
    const image = await asImage(n, c, unsupported);
    if (image) return [image];
    c.warn(n, `lost its ${unsupported}: hidden layers can't be turned into images`);
  }
  const layers = [...fills, ...strokes];
  if (!layers.length) return [];
  const own = base(n, c);
  if (layers.length === 1) return [merge(layers[0]!, own)];
  const grouped = group(own, layers, depth, n, c);
  if (grouped) return grouped;
  const image = await asImage(n, c, tooDeep);
  if (image) return [image];
  throw new Error(tooDeep);
}

const SEGMENT_FIELDS = ["fontName", "fontWeight", "fontSize", "fills", "letterSpacing", "lineHeight", "textDecoration", "textCase", "listOptions"] as const;

/** Stacks solid fills into the one colour they look like; null if any of them isn't solid. */
function flatColor(paints: readonly Paint[]) {
  let out = { r: 0, g: 0, b: 0, a: 0 };
  for (const p of paints.filter(VISIBLE_PAINT)) {
    if (p.type !== "SOLID") return null;
    const a = p.opacity ?? 1, total = a + out.a * (1 - a);
    const mix = (top: number, under: number) => (top * a + under * out.a * (1 - a)) / total;
    out = { r: mix(p.color.r, out.r), g: mix(p.color.g, out.g), b: mix(p.color.b, out.b), a: total };
  }
  return out;
}

async function convertText(n: Node, c: Context): Promise<LayerModel[]> {
  const t = n as unknown as TextNode, s = c.scale;
  if (!t.characters) return [];
  const segments = t.getStyledTextSegments([...SEGMENT_FIELDS]);
  const colors = segments.map((g) => flatColor(g.fills));
  const why = t.hasMissingFont ? "its font is missing in Figma" : n.textOrientation === "VERTICAL" ? "vertical text is not supported" : colors.includes(null) ? "gradient or image text fill" : null;
  if (why) {
    const image = await asImage(n, c, why);
    if (image) return [image];
    c.warn(n, `hidden, so it stayed text although ${why}; check it in Photoshop`);
  }

  const own = base(n, c);
  const opacities = colors.map((k) => (k ? k.a : 1));
  const opacity = Math.max(0, ...opacities);
  if (opacities.some((a) => Math.abs(a - opacity) > 0.005)) c.warn(n, "text colours with different opacity now share the strongest one");
  if (segments.some((g) => g.listOptions && g.listOptions.type !== "NONE")) c.warn(n, "list bullets and numbers are not exported");

  const runs = segments.map((g, i): TextRun => {
    const k = colors[i], spacing = g.letterSpacing;
    // A style can change in the middle of a word, so a run only starts a word after a space.
    const inWord = i > 0 && /\S$/.test(segments[i - 1]!.characters);
    const title = () => g.characters.replace(/(^|\s)(\S)/g, (all, a: string, b: string) => (inWord && !a ? all : a + b.toUpperCase()));
    const text = g.textCase === "LOWER" ? g.characters.toLowerCase() : g.textCase === "TITLE" ? title() : g.characters;
    return {
      text, fontKey: fontKey(g.fontName, g.fontWeight), family: g.fontName.family, style: g.fontName.style, size: g.fontSize * s,
      color: k ? { r: k.r, g: k.g, b: k.b } : { r: 0, g: 0, b: 0 },
      tracking: spacing.unit === "PERCENT" ? spacing.value * 10 : (spacing.value / g.fontSize) * 1000,
      lineHeight: g.lineHeight.unit === "AUTO" ? null : (g.lineHeight.unit === "PIXELS" ? g.lineHeight.value : (g.lineHeight.value / 100) * g.fontSize) * s,
      underline: g.textDecoration === "UNDERLINE", strike: g.textDecoration === "STRIKETHROUGH",
      caps: g.textCase === "UPPER" ? "all" : g.textCase === "SMALL_CAPS" || g.textCase === "SMALL_CAPS_FORCED" ? "small" : "normal",
    };
  });

  const m = documentMatrix(n, c);
  const strokes: StrokeModel[] = [];
  for (const p of (n.strokes ?? []).filter(VISIBLE_PAINT)) {
    const stroke = n.strokeWeight === 0 ? null : simpleStroke(n, p, c);
    if (stroke) strokes.push(stroke);
    else if (n.strokeWeight !== 0) c.warn(n, "its text stroke can't be written for Photoshop and was dropped");
  }
  const paragraph = (field: "paragraphSpacing" | "paragraphIndent"): number => {
    const value = t[field];
    if (typeof value !== "symbol") return value || 0;
    c.warn(n, "its paragraphs have different spacing or indents; all now use the first one's");
    return t.getStyledTextSegments([field])[0]?.[field] || 0;
  };
  const model: TextModel = {
    // Layer opacity would fade the stroke too, so with a stroke the fill's own opacity is kept apart.
    ...own, ...(strokes.length ? { fillOpacity: opacity } : { opacity: own.opacity * opacity }), kind: "text", runs, box: t.textAutoResize !== "WIDTH_AND_HEIGHT",
    align: t.textAlignHorizontal, verticalAlign: t.textAlignVertical,
    paragraphSpacing: paragraph("paragraphSpacing") * s, paragraphIndent: paragraph("paragraphIndent") * s, w: t.width * s, h: t.height * s,
    matrix: [m[0] / s, m[1] / s, m[2] / s, m[3] / s, m[4], m[5]], glyphs: { paths: toPaths(n.fillGeometry), matrix: m }, strokes,
  };
  if (model.box && ((t.textAutoResize as string) === "TRUNCATE" || t.textTruncation === "ENDING")) {
    c.warn(n, "truncated text: the full text is kept, so Photoshop may show a line more than Figma");
  }
  // Figma's SVG holds the real baselines. Its origin is the top left of what the layer draws.
  const rb = t.absoluteRenderBounds, back = invert(toMat(t.absoluteTransform));
  if (rb && back && t.characters.trim()) {
    const svg = await t.exportAsync({ format: "SVG_STRING", svgOutlineText: false }).catch(() => "");
    // A parent frame that cuts the text also cuts `rb`, and then it no longer is the SVG's origin.
    const size = /<svg[^>]*?\swidth="([\d.]+)"[^>]*?\sheight="([\d.]+)"/.exec(svg);
    const cut = size && (Math.abs(Number(size[2]) - rb.height) > 1.5 || (m[1] !== 0 && Math.abs(Number(size[1]) - rb.width) > 1.5));
    if (svg && !cut) {
      model.svg = svg;
      model.svgMatrix = mul([s, 0, 0, s, 0, 0], mul(back, [1, 0, 0, 1, rb.x, rb.y]));
    }
  }
  return [model];
}

/** A mask simple enough to be Photoshop paths. */
function vectorMaskOf(n: Node, c: Context): Outline | null {
  if (!SHAPES.has(n.type) || n.maskType === "LUMINANCE") return null;
  const paths = shapePaths(n);
  if (!paths.length) return null;
  const outline = { paths, matrix: documentMatrix(n, c) };
  if (n.maskType === "VECTOR") return outline;
  const fills = Array.isArray(n.fills) ? (n.fills as Paint[]).filter(VISIBLE_PAINT) : [];
  const solid = fills.some((p) => p.type === "SOLID" && (p.opacity ?? 1) === 1);
  return solid && !(n.strokes ?? []).some(VISIBLE_PAINT) && !activeEffects(n).length && (n.opacity ?? 1) === 1 ? outline : null;
}

/** What one child became. A mask and the layers it covers are one entry, so they stay together. */
interface Entry {
  kid: Node;
  layers: LayerModel[];
}

/** Auto layout can stack its first child on top. Absolutely positioned children keep their place. */
function stacked(n: Node, entries: Entry[]): LayerModel[] {
  const first = n.itemReverseZIndex === true && (n.layoutMode === "HORIZONTAL" || n.layoutMode === "VERTICAL");
  if (!first) return entries.flatMap((e) => e.layers);
  const inFlow = (e: Entry) => e.kid.layoutPositioning !== "ABSOLUTE";
  const flow = entries.filter(inFlow);
  return entries.flatMap((e) => (inFlow(e) ? flow.pop()! : e).layers);
}

async function convertChildren(n: Node, depth: number, c: Context): Promise<LayerModel[]> {
  const kids = (n.children ?? []) as readonly Node[];
  const out: Entry[] = [];
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i]!;
    // A hidden mask masks nothing, so it is exported like any other hidden layer.
    if (!kid.isMask || !kid.visible) {
      out.push({ kid, layers: await convert(kid, depth, c) });
      continue;
    }
    // A mask covers the layers above it, up to the next mask.
    if (depth >= MAX_GROUP_DEPTH) throw new Error(tooDeep); // the container around it becomes an image
    const covered: Entry[] = [];
    while (i + 1 < kids.length && !(kids[i + 1]!.isMask && kids[i + 1]!.visible)) covered.push({ kid: kids[++i]!, layers: await convert(kids[i]!, depth + 1, c) });
    const masked = stacked(n, covered);
    if (!masked.length) continue;
    const clip = vectorMaskOf(kid, c);
    const extra: Pick<GroupModel, "clip" | "mask"> = clip ? { clip } : { mask: await pixelMask(kid, c) };
    out.push({ kid, layers: group({ ...part(`${kid.name} (mask)`, 1, "PASS_THROUGH"), locked: !!kid.locked }, masked, depth, kid, c, extra)! });
  }
  return stacked(n, out);
}

async function pixelMask(n: Node, c: Context): Promise<MaskModel> {
  const png = await render(n, c).catch(() => null);
  // Painted here instead if Figma won't draw a mask on its own. Its warnings would only repeat the PNG's.
  const layers = await convertNode(n, 0, { ...c, warn() {} }).catch(() => []);
  return { luminance: n.maskType === "LUMINANCE", ...(png ? { png } : {}), layers };
}

/** A fill only Figma can draw. */
function unsupportedFill(n: Node): string | null {
  const fills = Array.isArray(n.fills) ? (n.fills as Paint[]).filter(VISIBLE_PAINT) : [];
  const known = ["SOLID", "IMAGE", "GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR"];
  const p = fills.find((f) => !known.includes(f.type) || (f.type === "IMAGE" && adjusted(f)));
  return p ? `${paintName(p)} fill` : null;
}

/** A container's own paint and children, bottom to top, without the group around them. */
async function contents(n: Node, depth: number, c: Context): Promise<{ layers: LayerModel[]; top: LayerModel[] }> {
  const { fills, strokes, unsupported } = await paintParts(n, c);
  if (unsupported) c.warn(n, `lost its ${unsupported}: turning the frame into an image would lose its layers`);
  const children = await convertChildren(n, depth, c);
  // A frame that clips draws its stroke over its children; any other frame draws it underneath.
  return n.clipsContent ? { layers: [...fills, ...children], top: strokes } : { layers: [...fills, ...strokes, ...children], top: [] };
}

async function convertContainer(n: Node, depth: number, c: Context): Promise<LayerModel[]> {
  const unsupported = textNodesIn(n).length ? null : unsupportedFill(n);
  const flat = unsupported && (await asImage(n, c, unsupported));
  if (flat) return [flat];
  const own = base(n, c);
  const clip: Outline | undefined = clipNeeded(n) ? { paths: shapePaths(n), matrix: documentMatrix(n, c) } : undefined;
  const plain = own.opacity === 1 && (own.blend === "PASS_THROUGH" || own.blend === "NORMAL") && !own.effects.length && !clip;
  if (depth >= MAX_GROUP_DEPTH && !plain) {
    const image = await asImage(n, c, tooDeep);
    if (image) return [image];
  }
  // Contents that stay in this group are one level down; dissolved ones stay where they are.
  const inner = Math.min(depth + 1, MAX_GROUP_DEPTH);
  // The group's mask would cut off a stroke that reaches outside the frame, so that needs its own group.
  const reaches = clip && n.strokeAlign !== "INSIDE" && (n.strokes ?? []).some(VISIBLE_PAINT) && inner < MAX_GROUP_DEPTH;
  const { layers, top } = await contents(n, reaches ? inner + 1 : inner, c);
  if (reaches) {
    const content = group(part(`${n.name} content`, 1, "PASS_THROUGH"), layers, inner, n, c, { clip })!;
    return group(own, [...content, ...top], depth, n, c)!;
  }
  const grouped = group(own, [...layers, ...top], depth, n, c, clip ? { clip } : {});
  if (grouped) return grouped;
  // Too deep, has a look of its own, and hidden, so Figma can't draw it: keep the layers, lose the look.
  c.warn(n, "lost its group opacity, effects or clipping: hidden layers can't be turned into images");
  return group({ ...own, opacity: 1, blend: "PASS_THROUGH", effects: [] }, [...layers, ...top], depth, n, c)!;
}

async function convertNode(n: Node, depth: number, c: Context): Promise<LayerModel[]> {
  if (n.type === "SLICE") return [];
  const effects = activeEffects(n);
  if (effects.some((e) => e.type === "BACKGROUND_BLUR")) c.warn(n, "background blur was dropped");
  const hard = effects.find((e) => e.type !== "BACKGROUND_BLUR" && !isShadow(e));
  if (hard) {
    const name = readable(hard.type);
    const image = textNodesIn(n).length ? null : await asImage(n, c, `${name} effect`);
    if (image) return [image];
    c.warn(n, `${name} effect was dropped to keep the layer editable`);
  }
  if (n.type === "TEXT") return convertText(n, c);
  if (SHAPES.has(n.type)) return convertShape(n, depth, c);
  if (CONTAINERS.has(n.type)) return convertContainer(n, depth, c);
  // e.g. a repeat (TRANSFORM_GROUP): its copies only exist in Figma's picture, not among its children.
  const image = await asImage(n, c, `${readable(n.type)} layers are not supported${textNodesIn(n).length ? ", so its text can't be edited" : ""}`);
  if (image) return [image];
  throw new Error(`${n.type} layers are not supported`);
}

/** One layer, never letting its failure stop the export. */
async function convert(n: Node, depth: number, c: Context, selected = false): Promise<LayerModel[]> {
  if (!n.visible && !c.includeHidden && !selected) return [];
  try {
    return await convertNode(n, depth, c);
  } catch (e) {
    const why = reason(e);
    const image = await asImage(n, c, why);
    if (image) return [image];
    c.warn(n, `left out: ${why}`);
    return [];
  }
}

// ---- Export ---------------------------------------------------------------------------------

interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A frame's own bounds; for anything else, everything it draws. */
function documentArea(n: Node): Area | null {
  return isFrame(n) ? n.absoluteBoundingBox : n.absoluteRenderBounds ?? n.absoluteBoundingBox;
}

const documentSize = (a: Area, scale: number, frame: boolean) => {
  const round = (v: number) => Math.max(1, frame ? Math.round(v * scale) : Math.ceil(v * scale - 1e-3));
  return { width: round(a.width), height: round(a.height) };
};

function sizeProblem(n: Node, scale: number): string | null {
  const area = documentArea(n);
  if (!area) return `${n.name} has no size to export`;
  const { width, height } = documentSize(area, scale, isFrame(n));
  if (width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_PIXELS) return null;
  return `${n.name} would be ${width} × ${height} px, which is too large for a PSD export (at most ${MAX_SIDE} px per side and ${MAX_PIXELS / 1e6} megapixels). ${scale > 1 ? "Try the 1x size." : "Export smaller parts of it instead."}`;
}

/** The exported frame is the document itself, so its contents only need a group if it has a look of its own. */
async function frameLayers(n: Node, c: Context): Promise<LayerModel[]> {
  const dropped = activeEffects(n).filter((e) => !isShadow(e));
  if (!textNodesIn(n).length) {
    const blocker = dropped.find((e) => e.type !== "BACKGROUND_BLUR");
    const why = blocker ? `${readable(blocker.type)} effect` : unsupportedFill(n);
    const image = why && (await asImage(n, c, why));
    if (image) return [image];
  }
  for (const e of dropped) c.warn(n, `${readable(e.type)} effect was dropped`);
  const own = base(n, c);
  // The canvas edge already crops an upright frame, so only its rounded corners need a real clip.
  const clip = clipNeeded(n, tilted(n)) ? { clip: { paths: shapePaths(n), matrix: documentMatrix(n, c) } } : {};
  const wrap = own.opacity < 1 || own.effects.length > 0 || "clip" in clip;
  const { layers, top } = await contents(n, wrap ? 1 : 0, c);
  const all = [...layers, ...top];
  return wrap ? group({ ...own, visible: true }, all, 0, n, c, clip)! : all;
}

async function buildDocument(n: Node, scale: number, c: Context): Promise<DocModel> {
  const area = documentArea(n)!;
  const size = documentSize(area, scale, isFrame(n));
  const layers = isFrame(n) ? await frameLayers(n, c) : (await convert(n, 0, c, true)).map((l) => ({ ...l, visible: true }));
  const composite = await render(n, c).catch(() => null);
  return { name: n.name, ...size, layers, ...(composite ? { composite } : {}) };
}

let next: (() => void) | null = null;
let exporting = false;

async function exportNodes(ids: string[], scale: number, includeHidden: boolean) {
  const nodes: Node[] = [];
  for (const id of ids) {
    const n = await figma.getNodeByIdAsync(id);
    if (n && "exportAsync" in n) nodes.push(n as unknown as Node);
  }
  for (const n of nodes) {
    const problem = sizeProblem(n, scale);
    if (problem) return post({ type: "error", message: problem });
  }
  if (!nodes.length) return post({ type: "error", message: "Nothing to export. Select a frame or layer first." });

  const warnings: Warning[] = [];
  const seen = new Set<string>();
  const warn: Context["warn"] = (n, text) => {
    const key = `${n.name}\n${text}`;
    if (!seen.has(key)) warnings.push({ layer: n.name, text });
    seen.add(key);
  };
  const knownFonts = new Set<string>();
  const sentImages = new Set<string>();
  const total = nodes.length;
  const sliceSpan = 88 / total;
  for (const [i, n] of nodes.entries()) {
    const sliceStart = 4 + i * sliceSpan;
    const suffix = total > 1 ? ` (${i + 1}/${total})` : "";
    post({ type: "progress", message: `Reading ${n.name}${suffix}…`, percent: Math.round(sliceStart) });
    try {
      const area = documentArea(n)!;
      const c: Context = { scale, origin: { x: area.x, y: area.y }, includeHidden, images: new Map(), sentImages, warn };
      const doc = await buildDocument(n, scale, c);
      const wanted = new Set(fontsIn(doc.layers).filter((key) => !knownFonts.has(key)));
      const usedFonts = collectFonts(n, wanted);
      let fonts: FontSample[] = [];
      if (usedFonts.length) {
        const fontStart = sliceStart + sliceSpan * 0.35;
        const fontEnd = sliceStart + sliceSpan * 0.5;
        post({ type: "progress", message: `Reading font names (1/${usedFonts.length})…`, percent: Math.round(fontStart) });
        fonts = await samplePdfs(usedFonts, (done, fontTotal) => {
          const pct = fontStart + (done / fontTotal) * (fontEnd - fontStart);
          post({ type: "progress", message: `Reading font names (${done}/${fontTotal})…`, percent: Math.round(pct) });
        });
      }
      for (const f of fonts) knownFonts.add(f.key);
      const images: Record<string, Uint8Array> = {};
      c.images.forEach((bytes, hash) => (images[hash] = bytes));
      // One document at a time: the next one is only read when this PSD is written.
      const written = new Promise<void>((resolve) => {
        next = () => {
          next = null;
          resolve();
        };
      });
      post({ type: "document", doc, images, fonts, index: i, total });
      // Only now: a document that failed before this point never delivered its images.
      for (const hash of c.images.keys()) sentImages.add(hash);
      await written;
    } catch (e) {
      warn(n, `could not be exported: ${reason(e)}`);
    } finally {
      next = null;
    }
  }
  post({ type: "exported", warnings });
}

figma.on("selectionchange", selectionInfo);
selectionInfo();

figma.ui.onmessage = async (msg: ToMain) => {
  if (!msg) return;
  if (msg.type === "ready") {
    selectionInfo();
    return;
  }
  if (msg.type === "resize") {
    if (typeof msg.height === "number" && Number.isFinite(msg.height)) {
      figma.ui.resize(360, Math.min(Math.max(Math.round(msg.height), 240), 640));
    }
    return;
  }
  if (msg.type === "next") {
    const resume = next;
    next = null;
    resume?.();
    return;
  }
  if (msg.type === "export" && !exporting) {
    exporting = true;
    try {
      await exportNodes(msg.ids, msg.scale, msg.includeHidden);
    } catch (e) {
      post({ type: "error", message: reason(e) });
    } finally {
      next = null;
      exporting = false;
    }
  }
};
