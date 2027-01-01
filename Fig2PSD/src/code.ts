// Main thread: reads the selected layers and describes each one as a plain document model. The UI
// thread, which has a canvas, paints it and writes the PSD. Nothing here changes the Figma document.

import { BLEND } from "./model";
import type {
  DocModel, EffectModel, FontSample, GradientStop, GroupModel, LayerModel, LiveShape, Mat, MaskModel, Outline, PathData, PixelModel, Placed, PngModel,
  OverlayModel, ShapeFill, ShapeModel, StrokeModel, TextModel, TextRun, ToMain, ToUI, Warning,
} from "./model";
import type { Box } from "./paths";
import { IDENTITY, apply, ellipsePath, fitRadii, invert, mul, parseOutline, pathBounds, roundedRect, shapeFromPath, uprightBox } from "./paths";
import { MAX_FEATHER, MAX_GROUP_DEPTH, MAX_PIXELS, MAX_SIDE } from "./photoshop";
import { LINE_ASCENT, LINE_DESCENT, textLines } from "./text";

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
//
// A frame that clips raises two questions, and they look at different things:
// - Does its stroke need a layer of its own, above the children? Only if FIGMA shows a child on it. See `strokeCovered`.
// - Does its group need a mask? Only if something in the PSD would show outside the frame. See `clipNeeded`.
// Truncated text is the clearest difference: Figma shows the cut text, but the PSD holds all of it.

type Picture = "figma" | "psd";

/**
 * The faintest paint that counts, as an opacity: one of the 255 steps of an 8-bit pixel. A blurred shadow
 * never quite ends, but below this it can't change a pixel by even one step, so nobody can see it.
 * Raising it joins more strokes, at the price of a faint shadow lying over them.
 */
const FAINTEST = 1 / 255;

/**
 * The standard deviation of Figma's layer blur, as a part of its radius. Measured on Figma's own pictures of
 * glows with radii from 130 to 444.
 */
const LAYER_BLUR = 0.42;

/** Something painted: a box, or a blurred one. */
interface Area {
  box: Box; // before blurring
  soft: number; // the blur's standard deviation; 0 is a hard edge
  alpha: number;
  limit?: Box; // what clips and masks leave of a blurred box. A hard one is simply cut.
}

const TOUCH = 0.01; // positions are rounded, so anything this close only touches

const grown = (b: Box, by: number): Box => ({ x0: b.x0 - by, y0: b.y0 - by, x1: b.x1 + by, y1: b.y1 + by });

/** The part of a box inside another one; null if nothing is left. A box without width or height, like a line's, can still be inside. */
function cut(b: Box, to: Box): Box | null {
  const r: Box = { x0: Math.max(b.x0, to.x0), y0: Math.max(b.y0, to.y0), x1: Math.min(b.x1, to.x1), y1: Math.min(b.y1, to.y1) };
  const left = (size: number, before: number) => size > TOUCH || (before <= TOUCH && size >= 0);
  return left(r.x1 - r.x0, b.x1 - b.x0) && left(r.y1 - r.y0, b.y1 - b.y0) ? r : null;
}

/** Does a layer draw anything besides its children? Yes, unless it is sure not to. */
function paintsItself(n: Node): boolean {
  if (n.type === "GROUP") return false; // its effects fall from its children
  if (!CONTAINERS.has(n.type) && !SHAPES.has(n.type) && n.type !== "TEXT") return true;
  // Missing or mixed fills count as paint. An inner shadow only shows on top of other paint.
  const fills = Array.isArray(n.fills) ? (n.fills as Paint[]).some(VISIBLE_PAINT) : true;
  return fills || (n.strokes ?? []).some(VISIBLE_PAINT) || activeEffects(n).some((e) => e.type !== "INNER_SHADOW");
}

const around = (a: Box, b: Box): Box => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) });
const within = (b: Box, to: Box) => b.x0 >= to.x0 && b.y0 >= to.y0 && b.x1 <= to.x1 && b.y1 <= to.y1;
/** The upright bounds of a box after a matrix. */
const moved = (b: Box, m: Mat): Box => uprightBox(mul(m, [1, 0, 0, 1, b.x0, b.y0]), b.x1 - b.x0, b.y1 - b.y0, [0, 0, 0, 0]).box;

/** The bounds of some of Figma's geometry, in the node's own space. Null if there is none, or it can't be read. */
function geometryBox(paths: () => PathData[]): Box | null {
  try {
    return pathBounds(parseOutline({ paths: paths(), matrix: IDENTITY }));
  } catch {
    return null;
  }
}

/** How far a layer's visible stroke reaches outside its outline. */
function strokeReach(n: Node): number {
  if (!(n.strokes ?? []).some(VISIBLE_PAINT)) return 0;
  const width: number = typeof n.strokeWeight === "number" ? n.strokeWeight : Math.max(0, ...[n.strokeTopWeight, n.strokeRightWeight, n.strokeBottomWeight, n.strokeLeftWeight].filter((w) => typeof w === "number"));
  if (n.strokeAlign === "CENTER") return width / 2;
  // A line has no inside, and an open vector's stroke is always written centred.
  if (n.strokeAlign === "INSIDE") return n.type === "LINE" ? width : SHAPES.has(n.type) && hasEnds(n) ? width / 2 : 0;
  return width;
}

/** Strokes that Figma's own outline describes better than a width: arrows and other ends, brushes, changing widths. */
function irregularStroke(n: Node): boolean {
  if (!SHAPES.has(n.type) || !(n.strokes ?? []).some(VISIBLE_PAINT)) return false;
  const profile = n.variableWidthStrokeProperties, complex = n.complexStrokeProperties;
  return hasEnds(n) || typeof n.strokeWeight !== "number" || (profile && profile.widthProfile !== "UNIFORM") || (complex && complex.type !== "BASIC");
}

/** An area as far as it could possibly be seen: a blur is gone after three standard deviations. */
function extent({ box, soft, limit }: Area): Box {
  const all = grown(box, 3 * soft);
  return (limit && cut(all, limit)) ?? all;
}

/** What is left of an area inside a box. */
function cutArea(a: Area, to: Box): Area[] {
  const left = cut(extent(a), to);
  return left ? [a.soft ? { ...a, limit: left } : { ...a, box: left }] : [];
}

/**
 * Areas with a node's drop shadows, blurs and opacity. Every shadow is cast by the layer itself, not by
 * another shadow; a blur then softens the layer and its shadows. Inner shadows stay inside the layer.
 */
function withEffects(areas: Area[], n: Node, space: Mat, picture: Picture): Area[] {
  let out = areas;
  let blur = 0;
  const [a, b, d, e] = toMat(n.absoluteTransform), turned = a < 0 || e < 0 || Math.abs(b) > 1e-4 || Math.abs(d) > 1e-4;
  for (const fx of activeEffects(n) as readonly any[]) {
    if (fx.type === "LAYER_BLUR") blur = Math.hypot(blur, Math.max(fx.radius || 0, fx.startRadius || 0) * LAYER_BLUR);
    if (fx.type !== "DROP_SHADOW") continue;
    // Photoshop has no negative spread, so there the shadow is larger.
    const spread = picture === "psd" ? Math.max(0, fx.spread || 0) : fx.spread || 0, soft = (fx.radius || 0) / 2;
    // An offset is written along the page. Whether Figma turns it with its layer is not confirmed, so then both count.
    for (const m of turned ? [space, mul(space, [a, b, d, e, 0, 0])] : [space]) {
      const x = m[0] * fx.offset.x + m[2] * fx.offset.y, y = m[1] * fx.offset.x + m[3] * fx.offset.y;
      const cast = (from: Box, by: number): Box => ({ x0: from.x0 + x - by, y0: from.y0 + y - by, x1: from.x1 + x + by, y1: from.y1 + y + by });
      out = out.concat(areas.map((k) => ({
        box: cast(k.box, spread), soft: Math.hypot(k.soft, soft), alpha: k.alpha * (fx.color?.a ?? 1), ...(k.limit ? { limit: cast(k.limit, spread + 3 * soft) } : {}),
      })).filter(({ box }) => box.x1 >= box.x0 && box.y1 >= box.y0));
    }
  }
  return out.map((k) => ({
    ...k, soft: Math.hypot(k.soft, blur), alpha: k.alpha * (n.opacity ?? 1), ...(k.limit ? { limit: grown(k.limit, 3 * blur) } : {}),
  })).filter((k) => k.alpha >= FAINTEST);
}

/** How many lines a text takes when this many letters fit on one. */
function wrappedLines(characters: string, fit: number): number {
  const room = Math.max(1, Math.floor(fit));
  let lines = 0;
  for (const paragraph of characters.split(/[\n\u2028]/)) {
    let used = 0;
    lines++;
    for (const { length } of paragraph.split(" ")) {
      if (used && used + 1 + length > room) {
        lines++;
        used = 0;
      }
      used += (used ? 1 : 0) + length;
      for (; used > room; used -= room) lines++; // a word longer than the line
    }
  }
  return lines;
}

/**
 * The box a text layer's lines really fill, in its own space and without stroke or effects. Lines can run
 * out of a box of fixed size. Truncated text fills less in Figma than in the PSD, which holds all of it.
 * `reach` is what stroke and effects add, which Figma's picture includes.
 */
async function textInk(n: Node, c: Context, reach: number, picture: Picture): Promise<Box> {
  const t = n as unknown as TextNode, w = t.width, h = t.height;
  const glyphs = geometryBox(() => toPaths(n.fillGeometry));
  let ink: Box = { x0: 0, y0: 0, x1: w, y1: h };
  if (glyphs) ink = around(ink, glyphs);
  if (!t.characters?.trim()) return ink;
  let segments: Pick<StyledTextSegment, "fontSize" | "lineHeight" | "letterSpacing">[] = [];
  try {
    segments = t.getStyledTextSegments(["fontSize", "lineHeight", "letterSpacing"]);
  } catch {
    // typical values will do
  }
  const size = Math.max(0, ...segments.map((g) => g.fontSize)) || 12;
  const lineHeight = Math.max(0, ...segments.map((g) => (g.lineHeight.unit === "AUTO" ? 1.2 * g.fontSize : g.lineHeight.unit === "PIXELS" ? g.lineHeight.value : (g.lineHeight.value / 100) * g.fontSize))) || 1.2 * size;
  const hugs = (t.textAutoResize === "HEIGHT" || t.textAutoResize === "WIDTH_AND_HEIGHT") && !t.maxHeight && !t.maxWidth;
  const truncates = (t.textAutoResize as string) === "TRUNCATE" || t.textTruncation === "ENDING";
  // Lines taller than the box leave it at the bottom, or possibly on both sides if they aren't set from the top.
  const spill = (height: number) => {
    const over = Math.max(0, height - h);
    ink = around(ink, { x0: 0, x1: w, y0: t.textAlignVertical === "TOP" ? 0 : -over, y1: h + over });
  };

  const drawn = await textPicture(n, c);
  const lines = drawn ? textLines(drawn.svg, drawn.toLocal) : [];
  const first = lines[0]?.y ?? 0, last = lines[lines.length - 1]?.y ?? 0;
  if (lines.length && drawn!.placed) {
    // Lines inside a box that fits its text need no guess at their height, if the letters are known.
    const loose = !hugs || !glyphs;
    ink = around(ink, { x0: 0, x1: w, y0: loose || first < 0 ? first - LINE_ASCENT * size : 0, y1: loose || last > h ? last + LINE_DESCENT * size : h });
  } else if (lines.length) {
    spill(last - first + lineHeight); // cut by a parent: only the distance between the lines is known
  }
  if (drawn?.cutX || drawn?.cutY) {
    // The picture is larger than the part left by the parents, but where it starts is not known.
    const [a, b] = toMat(n.absoluteTransform), box = n.absoluteBoundingBox!;
    const more = (has: number, room: number) => (has > room + 2 * reach + 1.5 ? has - room - 2 * reach : 0);
    const overX = drawn.cutX ? more(drawn.width, box.width) : 0, overY = drawn.cutY && !lines.length ? more(drawn.height, box.height) : 0;
    const [x, y] = tilted(n) ? [Math.hypot(overX, overY), Math.hypot(overX, overY)] : Math.abs(a) > Math.abs(b) ? [overX, overY] : [overY, overX];
    ink = around(ink, { x0: -x, y0: -y, x1: w + x, y1: h + y });
  }

  // Nothing to measure, e.g. in a hidden frame: count lines as if every letter were as wide as it is tall.
  const spacing = Math.max(0, ...segments.map((g) => (g.letterSpacing.unit === "PERCENT" ? (g.letterSpacing.value / 100) * g.fontSize : g.letterSpacing.value)));
  const widths = t.characters.split(/[\n\u2028]/).map((p) => p.length * (size + spacing));
  const gaps = (widths.length - 1) * (typeof t.paragraphSpacing === "number" ? t.paragraphSpacing : 0);
  if (!drawn && (truncates ? picture === "psd" : !hugs)) spill(wrappedLines(t.characters, w / (size + spacing)) * lineHeight + gaps);

  if (picture === "figma") return ink;

  // The full text is exported, so what Figma truncates can show up in Photoshop.
  const count = (s: string) => s.replace(/[\s\u2026]/g, "").length;
  if (truncates && drawn && lines.reduce((sum, l) => sum + count(l.text), 0) < count(t.characters)) {
    if (t.textAutoResize !== "WIDTH_AND_HEIGHT") ink.y1 = Math.max(ink.y1, h + lineHeight); // a text box has room for one more line
    else {
      const wide = Math.max(...widths);
      ink = around(ink, { x0: Math.min(0, w - wide), y0: 0, x1: Math.max(w, wide), y1: first + (widths.length - 1) * lineHeight + gaps + LINE_DESCENT * size });
    }
  }
  return ink;
}

/**
 * Everything a node paints, NOT cut by ancestor clips (absoluteRenderBounds already is). The areas stay
 * apart, because the space between two children is not painted.
 * `space` takes page coordinates to the ones the areas are measured in.
 */
async function paintAreas(n: Node, space: Mat, c: Context, picture: Picture): Promise<Area[]> {
  if (!n.absoluteBoundingBox || n.opacity === 0) return [];
  const own = paintsItself(n), page = toMat(n.absoluteTransform), matrix = mul(space, page);
  const plain: Box = { x0: 0, y0: 0, x1: n.width, y1: n.height };
  const solid = (box: Box): Area => ({ box, soft: 0, alpha: 1 });
  const effects = (areas: Area[], to = space) => withEffects(areas, n, to, picture);
  const out: Area[] = [];
  const seen: Area[] = [];
  if (own) {
    const stroke = strokeReach(n);
    let shape = plain;
    if (n.type === "TEXT") {
      const all = effects([solid(plain)], IDENTITY).map(extent).reduce(around, plain);
      shape = await textInk(n, c, stroke + Math.max(-all.x0, -all.y0, all.x1 - n.width, all.y1 - n.height), picture);
    } else if (SHAPES.has(n.type)) shape = around(plain, geometryBox(() => shapePaths(n)) ?? plain);
    // Grown before turning, so the corners of a turned stroke count too.
    shape = grown(shape, stroke);
    if (irregularStroke(n)) shape = around(shape, geometryBox(() => toPaths(n.strokeGeometry)) ?? shape);
    out.push(solid(moved(shape, matrix)));
    // What Figma drew of a layer whose own size says little. Upright on the page, so only used if it shows something new.
    const rb = n.absoluteRenderBounds;
    const known = CONTAINERS.has(n.type) || SHAPES.has(n.type);
    if (rb && (!known || activeEffects(n).some((e) => e.type !== "BACKGROUND_BLUR" && e.type !== "LAYER_BLUR" && !e.type.endsWith("_SHADOW")))) {
      const drawn: Box = { x0: rb.x, y0: rb.y, x1: rb.x + rb.width, y1: rb.y + rb.height };
      const expected = effects([solid(moved(shape, page))], IDENTITY).map(extent).reduce(around, moved(shape, page));
      if (!within(drawn, grown(expected, TOUCH))) seen.push({ ...solid(moved(drawn, space)), alpha: n.opacity ?? 1 });
    }
  }
  // A boolean's operands are only its ingredients. A painted frame's own box covers what its clip lets through.
  if (n.children && n.type !== "BOOLEAN_OPERATION" && !(own && n.clipsContent)) {
    const kids = await childAreas(n, space, c, picture), clip = moved(plain, matrix);
    for (const k of kids) out.push(...(n.clipsContent ? cutArea(k, clip) : [k]));
  }
  return [...effects(out), ...seen];
}

/** What a container's visible children paint. A mask paints nothing, and cuts the layers above it up to the next mask. */
async function childAreas(n: Node, space: Mat, c: Context, picture: Picture): Promise<Area[]> {
  const out: Area[] = [];
  let mask: Box | null | undefined; // null: the mask is empty, so it hides everything
  for (const k of (n.children ?? []) as readonly Node[]) {
    if (!k.visible) continue;
    if (k.isMask) {
      const outline = k.maskType === "VECTOR" && k.absoluteBoundingBox ? [moved({ x0: 0, y0: 0, x1: k.width, y1: k.height }, mul(space, toMat(k.absoluteTransform)))] : null;
      mask = (outline ?? (await paintAreas(k, space, c, picture)).map(extent)).reduce<Box | null>((all, b) => (all ? around(all, b) : b), null);
    } else if (mask !== null) {
      for (const a of await paintAreas(k, space, c, picture)) out.push(...(mask ? cutArea(a, mask) : [a]));
    }
  }
  return out;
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
 * Does a point `x`, `y` in from a frame's corner fall outside its rounding, or within `inset` of it?
 * Smoothed corners start further along the sides but still pass through the middle of the arc. Straight
 * lines between those points stay inside the real curve, so they never miss anything it cuts.
 */
function pastCorner(x: number, y: number, r: number, smoothing: number, inset: number): boolean {
  if (!(r > 0)) return false;
  if (!(smoothing > 0)) return r > inset && x < r && y < r && Math.hypot(r - x, r - y) > r - inset + TOUCH;
  const start = r * (1 + smoothing), middle = r * (1 - Math.SQRT1_2), far = Math.max(x, y), close = Math.min(x, y);
  const depth = (middle * (far - start) + (start - middle) * close) / Math.hypot(middle, start - middle);
  return far < start && depth < inset - TOUCH;
}

/** The share of a normal distribution below `z` (Abramowitz and Stegun 7.1.26, good to 7 digits). */
function below(z: number): number {
  const x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
  const tail = (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x)) / 2;
  return z > 0 ? 1 - tail : tail;
}

/** How opaque a blurred area is at one point. */
function strength({ box, soft, alpha }: Area, x: number, y: number): number {
  const across = (p: number, from: number, to: number) => below((to - p) / soft) - below((from - p) / soft);
  return alpha * across(x, box.x0, box.x1) * across(y, box.y0, box.y1);
}

/** Points along a corner's rounding, moved in by `inset`, as distances from the two sides. See `pastCorner`. */
function cornerPoints(r: number, smoothing: number, inset: number): [number, number][] {
  const steps = Array.from({ length: 33 }, (_, i) => i / 32);
  if (!(smoothing > 0)) return r > inset ? steps.map((i) => [r - (r - inset) * Math.cos((i * Math.PI) / 2), r - (r - inset) * Math.sin((i * Math.PI) / 2)]) : [];
  if (!(r > 0)) return [];
  const start = r * (1 + smoothing), middle = r * (1 - Math.SQRT1_2), slope = start - middle;
  return steps.flatMap((i): [number, number][] => {
    const far = middle + i * slope, close = (inset * Math.hypot(middle, slope) + middle * (start - far)) / slope;
    return close <= far ? [[far, close], [close, far]] : [];
  });
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/**
 * Does an area show outside a frame's outline, moved in by `inset`? `edges: false` only looks at the
 * rounded corners. Coordinates are the frame's own.
 */
function outside(a: Area, frame: Node, inset: number, edges: boolean): boolean {
  const right = frame.width, bottom = frame.height, smoothing = frame.cornerSmoothing || 0;
  const radii = fitRadii(right, bottom, cornerRadii(frame)), whole: Box = { x0: 0, y0: 0, x1: right, y1: bottom };
  const past = (b: Box) => {
    const [tl, tr, br, bl] = radii, { x0, y0 } = b, x1 = right - b.x1, y1 = bottom - b.y1;
    return pastCorner(x0, y0, tl, smoothing, inset) || pastCorner(x1, y0, tr, smoothing, inset) || pastCorner(x1, y1, br, smoothing, inset) || pastCorner(x0, y1, bl, smoothing, inset);
  };
  const beyond = (box: Box) => {
    if (edges && !within(box, grown(whole, TOUCH - inset))) return true;
    const b = cut(box, whole); // without `edges`, it can lie off the canvas
    return !!b && past(b);
  };
  if (!a.soft) return beyond(a.box);

  // A blurred box fades in every direction from its middle. So it is strongest outside either at the point
  // closest to its middle, if that is outside, or else somewhere along the outline.
  const all = edges ? extent(a) : cut(extent(a), whole);
  if (!all) return false;
  const shows = (x: number, y: number) => x >= all.x0 && x <= all.x1 && y >= all.y0 && y <= all.y1 && strength(a, x, y) >= FAINTEST;
  const x = clamp((a.box.x0 + a.box.x1) / 2, all.x0, all.x1), y = clamp((a.box.y0 + a.box.y1) / 2, all.y0, all.y1);
  if (beyond({ x0: x, y0: y, x1: x, y1: y })) return shows(x, y);
  if (edges && (shows(inset, y) || shows(right - inset, y) || shows(x, inset) || shows(x, bottom - inset))) return true;
  return radii.some((r, i) => cornerPoints(r, smoothing, inset).some(([dx, dy]) => shows(i === 0 || i === 3 ? dx : right - dx, i < 2 ? dy : bottom - dy)));
}

/** What a frame's children paint, in the frame's own space: a tilted frame's upright bounds are larger than the frame. */
async function contentAreas(frame: Node, c: Context, picture: Picture): Promise<Area[]> {
  const space = frame.clipsContent && frame.children ? invert(toMat(frame.absoluteTransform)) : null;
  return space ? childAreas(frame, space, c, picture) : [];
}

/** Would anything in the PSD show outside this frame without a mask? `edges: false` only looks at the rounded corners. */
async function clipNeeded(frame: Node, c: Context, edges = true): Promise<boolean> {
  return (await contentAreas(frame, c, "psd")).some((a) => outside(a, frame, 0, edges));
}

/**
 * Does Figma show any of a clipping frame's content on its stroke? `inset` is how far the stroke reaches
 * inwards. Without that the content never meets it, because the frame cuts it off right where the stroke starts.
 */
async function strokeCovered(frame: Node, c: Context, inset: number): Promise<boolean> {
  if (!(inset > 0)) return false;
  const whole: Box = { x0: 0, y0: 0, x1: frame.width, y1: frame.height };
  return (await contentAreas(frame, c, "figma")).flatMap((a) => cutArea(a, whole)).some((a) => outside(a, frame, inset, true));
}

// ---- Conversion -----------------------------------------------------------------------------

interface Context {
  scale: number;
  origin: { x: number; y: number };
  includeHidden: boolean;
  images: Map<string, Uint8Array>; // new in this document
  sentImages: ReadonlySet<string>; // already sent with an earlier one
  pictures: Map<string, Promise<TextPicture | null>>; // by text layer, because several frames can ask for the same one
  warn(node: { name: string }, text: string): void;
}

const VISIBLE_PAINT = (p: Paint) => p.visible !== false && (p.opacity ?? 1) > 0;
const isShadow = (e: Effect): e is DropShadowEffect | InnerShadowEffect => (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW") && e.blendMode in BLEND;
/** A blur of 0 is still in Figma's list but changes nothing, so it must not turn a layer into an image. */
const isIdle = (e: Effect) => (e.type === "LAYER_BLUR" || e.type === "BACKGROUND_BLUR") && !(e.radius > 0) && !(((e as { startRadius?: number }).startRadius ?? 0) > 0);
const activeEffects = (n: Node) => (n.effects ?? []).filter((e) => e.visible !== false && !isIdle(e));

function documentMatrix(n: Node, c: Context): Mat {
  const t = n.absoluteTransform as Transform, s = c.scale;
  return [t[0][0] * s, t[1][0] * s, t[0][1] * s, t[1][1] * s, (t[0][2] - c.origin.x) * s, (t[1][2] - c.origin.y) * s];
}

const toMat = (t: Transform): Mat => [t[0][0], t[1][0], t[0][1], t[1][1], t[0][2], t[1][2]];
const toPaths = (v: VectorPaths | undefined): PathData[] =>
  (v ?? []).filter((p) => p.data).map((p) => ({ data: p.data, rule: p.windingRule === "EVENODD" ? "EVENODD" : "NONZERO" }));

/** An ellipse that is neither an arc nor a ring. */
const fullEllipse = (n: Node): boolean => {
  const arc = n.arcData as ArcData | undefined;
  return n.type === "ELLIPSE" && (!arc || (!arc.innerRadius && Math.abs(arc.endingAngle - arc.startingAngle) > 2 * Math.PI - 1e-3));
};

/** A node's own outline. Figma can leave `fillGeometry` empty, so box-shaped layers and full ellipses have a stand-in. */
function shapePaths(n: Node): PathData[] {
  const own = toPaths(n.fillGeometry);
  if (own.length) return own;
  if (n.type === "RECTANGLE" || isFrame(n)) return [roundedRect(n.width, n.height, cornerRadii(n))];
  if (fullEllipse(n)) return [ellipsePath(n.width, n.height)];
  if (n.type === "VECTOR") return toPaths(n.vectorPaths);
  return [];
}

/** The size and corners of a shape Photoshop can keep live: upright boxes and ellipses, and circles at any angle. */
function liveShape(n: Node, c: Context): LiveShape | undefined {
  if (!(n.width > 0) || !(n.height > 0)) return undefined;
  const m = documentMatrix(n, c);
  if (fullEllipse(n)) {
    if (!tilted(n)) return { type: "ellipse", ...uprightBox(m, n.width, n.height, [0, 0, 0, 0]) };
    const size = Math.hypot(m[0], m[1]), e = 1e-3;
    const skewed = Math.abs(m[0] * m[2] + m[1] * m[3]) > e * size * size || Math.abs(size - Math.hypot(m[2], m[3])) > e * size;
    if (skewed || Math.abs(n.width - n.height) > e) return undefined;
    const { x, y } = apply(m, n.width / 2, n.height / 2), r = (n.width / 2) * size;
    return { type: "ellipse", box: { x0: x - r, y0: y - r, x1: x + r, y1: y + r }, radii: [0, 0, 0, 0] };
  }
  if ((n.type !== "RECTANGLE" && !isFrame(n)) || tilted(n)) return undefined;
  const radii = fitRadii(n.width, n.height, cornerRadii(n));
  // Smoothed corners are not circle arcs, so Photoshop would redraw them differently.
  if (n.cornerSmoothing > 0 && radii.some((r) => r > 0)) return undefined;
  const upright = uprightBox(m, n.width, n.height, radii);
  return { type: "rect", box: upright.box, radii: upright.radii.map((r) => r * c.scale) as LiveShape["radii"] };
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

type LinearFill = Extract<ShapeFill, { type: "linear" }>;

/** Figma's gradient space, through the node's 0-1 space and its size, to document pixels. */
function gradientMatrix(p: GradientPaint, n: Node, c: Context): Mat | null {
  const back = invert(toMat(p.gradientTransform));
  return back && mul(documentMatrix(n, c), mul([n.width, 0, 0, n.height, 0, 0], back));
}

/** Null when the gradient or the layer has no length to run along. */
function linearFill(p: GradientPaint, n: Node, c: Context): LinearFill | null {
  const g = gradientMatrix(p, n, c), inverse = g && invert(g);
  if (!g || !inverse) return null;
  // The gradient's value is inverse's x, so it grows along (ix, iy), square to its colour bands.
  const ix = inverse[0], iy = inverse[2], steep = ix * ix + iy * iy;
  const from = apply(g, 0, 0.5);
  return { type: "linear", from, to: { x: from.x + ix / steep, y: from.y + iy / steep }, stops: gradientStops(p) };
}

/** Null when the gradient comes out oval or has no size; only round ones exist in Photoshop. */
function radialFill(p: GradientPaint, n: Node, c: Context): Extract<ShapeFill, { type: "radial" }> | null {
  const g = gradientMatrix(p, n, c);
  if (!g) return null;
  const x = Math.hypot(g[0], g[1]), y = Math.hypot(g[2], g[3]);
  if (!(x > 1e-6) || Math.abs(x - y) > 0.01 * x || Math.abs(g[0] * g[2] + g[1] * g[3]) > 0.01 * x * x) return null;
  return { type: "radial", centre: apply(g, 0.5, 0.5), radius: x / 2, stops: gradientStops(p) };
}

/** One paint on one outline; null when only Figma can draw it. */
async function paintLayer(p: Paint, name: string, outline: Outline, n: Node, c: Context): Promise<ShapeModel | PixelModel | null> {
  const look = part(name, p.opacity ?? 1, p.blendMode && p.blendMode in BLEND ? p.blendMode : "NORMAL");
  if (p.type === "SOLID") return { ...look, kind: "shape", outline, fill: { type: "solid", color: { r: p.color.r, g: p.color.g, b: p.color.b } } };
  if (p.type === "GRADIENT_LINEAR") {
    const fill = linearFill(p, n, c);
    return fill && { ...look, kind: "shape", outline, fill };
  }
  const round = p.type === "GRADIENT_RADIAL" ? radialFill(p, n, c) : null;
  if (round) return { ...look, kind: "shape", outline, fill: round };
  if (p.type === "GRADIENT_RADIAL" || p.type === "GRADIENT_ANGULAR") {
    const matrix = gradientMatrix(p, n, c);
    return matrix && { ...look, kind: "pixels", outline, fill: { type: p.type === "GRADIENT_RADIAL" ? "radial" : "angular", matrix, stops: gradientStops(p) } };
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
      type: "image", hash: p.imageHash, mode: p.scaleMode, w: n.width, h: n.height, matrix: documentMatrix(n, c),
      crop: p.imageTransform && toMat(p.imageTransform), tileScale: p.scalingFactor || 1, rotation: p.scaleMode === "CROP" ? 0 : p.rotation ?? 0,
    },
  };
}

/**
 * Stroke settings Photoshop can hold, or null if the stroke has to be written as a filled outline.
 * `ends`: the line has ends, so arrows and other caps matter.
 */
function simpleStroke(n: Node, p: Paint, c: Context, ends: boolean): StrokeModel | null {
  if ((p.type !== "SOLID" && p.type !== "GRADIENT_LINEAR") || (p.blendMode && p.blendMode !== "NORMAL")) return null;
  const join = n.strokeJoin ?? "MITER";
  if (typeof n.strokeWeight !== "number" || typeof join !== "string") return null;
  const profile = n.variableWidthStrokeProperties as VariableWidthStrokeProperties | null | undefined;
  if ((profile && profile.widthProfile !== "UNIFORM") || (n.complexStrokeProperties && n.complexStrokeProperties.type !== "BASIC")) return null;
  const known = n.strokeCap === "ROUND" || n.strokeCap === "SQUARE";
  if (ends && !known && (n.strokeCap ?? "NONE") !== "NONE") return null;
  const gradient = p.type === "GRADIENT_LINEAR" ? linearFill(p, n, c) : null;
  const color = p.type === "SOLID" ? p.color : gradient?.stops[0]?.color;
  if (!color) return null;
  return {
    color: { r: color.r, g: color.g, b: color.b }, ...(gradient ? { gradient } : {}), opacity: p.opacity ?? 1, width: n.strokeWeight * c.scale, align: n.strokeAlign ?? "CENTER",
    cap: known ? n.strokeCap : "NONE", join: join as StrokeModel["join"], miterLimit: n.strokeMiterLimit ?? 4, dashes: (n.dashPattern ?? []).map((d: number) => d * c.scale),
  };
}

const isOpen = (paths: PathData[]) => paths.some((p) => (p.data.match(/M/g) ?? []).length > (p.data.match(/Z/g) ?? []).length);

/** Can the stroke have ends? A vector without its own path might, so that counts as yes. */
function hasEnds(n: Node): boolean {
  if (n.type !== "VECTOR") return n.type === "LINE";
  const raw = toPaths(n.vectorPaths);
  return !raw.length || isOpen(raw);
}

/** The line a stroke follows, when that is not the fill outline; null if only Figma's outline will do. */
function strokePaths(n: Node): { paths: PathData[]; open: boolean } | null {
  if (n.type === "LINE") return n.strokeAlign === "CENTER" ? { paths: [{ data: `M 0 0 L ${n.width} 0`, rule: "NONZERO" }], open: true } : null;
  const raw = n.type === "VECTOR" ? toPaths(n.vectorPaths) : [];
  if (isOpen(raw)) return n.cornerRadius ? null : { paths: raw, open: true };
  const paths = shapePaths(n);
  return paths.length ? { paths, open: false } : null;
}

interface PaintParts {
  fills: LayerModel[];
  strokes: LayerModel[];
  unsupported: string | null; // why some of it needs Figma's own rendering
}

/** Solid strokes share one width and position, so a stack of them looks the same as one in the combined colour. */
function flatStrokes(strokes: Paint[]): Paint[] {
  if (strokes.length < 2 || strokes.some((p) => p.type !== "SOLID" || (p.blendMode && p.blendMode !== "NORMAL"))) return strokes;
  const k = flatColor(strokes)!;
  return [{ type: "SOLID", color: { r: k.r, g: k.g, b: k.b }, opacity: k.a }];
}

/** Fades a fill without touching the rest of its layer. */
const fade = (fill: ShapeFill, by: number): ShapeFill =>
  fill.type === "solid" ? { ...fill, alpha: (fill.alpha ?? 1) * by } : { ...fill, stops: fill.stops.map((s) => ({ ...s, alpha: s.alpha * by })) };

const isOpaque = (fill: ShapeFill) => (fill.type === "solid" ? (fill.alpha ?? 1) === 1 : fill.stops.every((s) => s.alpha === 1));

/** A see-through stroke lying on an opaque fill, as the opaque colours the two make together. Null if those need a round gradient. */
function blended(stroke: StrokeModel, opacity: number, fill: ShapeFill): StrokeModel | null {
  const over = (under: RGB) => ({
    r: under.r + (stroke.color.r - under.r) * opacity, g: under.g + (stroke.color.g - under.g) * opacity, b: under.b + (stroke.color.b - under.b) * opacity,
  });
  if (fill.type === "solid") return { ...stroke, opacity: 1, color: over(fill.color) };
  const stops = fill.stops.map((s) => ({ ...s, color: over(s.color) }));
  // Nearly the same all the way round: a plain colour looks alike on a stroke, and is easier to change.
  const range = (["r", "g", "b"] as const).map((k) => [Math.min(...stops.map((s) => s.color[k])), Math.max(...stops.map((s) => s.color[k]))] as const);
  if (range.every(([lo, hi]) => hi - lo <= 20 / 255)) {
    const [r, g, b] = range.map(([lo, hi]) => (lo + hi) / 2);
    return { ...stroke, opacity: 1, color: { r: r!, g: g!, b: b! } };
  }
  return fill.type === "linear" ? { ...stroke, opacity: 1, gradient: { ...fill, stops } } : null;
}

/**
 * A fill and the stroke on top of it as one shape, or null if they need two. Checked in Photoshop 2020:
 * - Its Fill setting fades a shape's fill and leaves the stroke alone. Blend modes that take Fill differently
 *   (`inside`) get the opacity inside the fill instead.
 * - Overlays cover a shape's own stroke, but not a Stroke layer style.
 * - A see-through stroke cuts away the fill under it, where Figma lets the fill show through. On an opaque fill
 *   the mixed colour looks the same. Anywhere else it takes a Stroke layer style that overprints.
 */
function joinStroke(fill: ShapeModel & { fill: ShapeFill }, stroke: StrokeModel, opacity: number, inside: boolean): ShapeModel | null {
  const faded: ShapeModel = fill.opacity === 1 ? fill : inside ? { ...fill, opacity: 1, fill: fade(fill.fill, fill.opacity) } : { ...fill, opacity: 1, fillOpacity: fill.opacity };
  const style = stroke.dashes.length || stroke.gradient ? null : { ...faded, edge: { ...stroke, opacity } };
  if (fill.overlays) return style;
  if (opacity === 1 || stroke.gradient) return { ...faded, stroke: { ...stroke, opacity } };
  if (stroke.align === "OUTSIDE") {
    // Nothing overlaps, so one Opacity can fade both.
    return Math.abs(opacity - fill.opacity) < 1e-3 ? { ...fill, stroke: { ...stroke, opacity: 1 } } : { ...faded, stroke: { ...stroke, opacity } };
  }
  const mixed = stroke.align === "INSIDE" && fill.opacity === 1 && isOpaque(fill.fill) ? blended(stroke, opacity, fill.fill) : null;
  return mixed ? { ...fill, stroke: mixed } : style;
}

/** Several fills as one shape: the lowest is its own, the others lie on it as Gradient Overlays. Null if some can't. */
function stackedFills(fills: LayerModel[]): ShapeModel | null {
  const [first, ...rest] = fills;
  if (!rest.length || first?.kind !== "shape" || !first.fill || first.blend !== "NORMAL") return null;
  const overlays = rest.flatMap((l): OverlayModel[] => (l.kind === "shape" && l.fill && l.blend === "NORMAL" ? [{ fill: l.fill, opacity: l.opacity }] : []));
  if (overlays.length < rest.length) return null;
  return { ...first, name: "Fill", opacity: 1, overlays, ...(first.opacity < 1 ? { fillOpacity: first.opacity } : {}) };
}

/** One differently filled part of a vector. */
interface Region {
  fills: readonly Paint[];
  paths: PathData[];
}

/** The parts of a vector whose regions have their own fills, or null if they can't be told apart. */
function regionsOf(n: Node): Region[] | null {
  const network = n.type === "VECTOR" ? (n.vectorNetwork as VectorNetwork | undefined) : undefined;
  const paths = toPaths(n.fillGeometry), regions = network?.regions ?? [];
  if (!network || !regions.length || regions.length !== paths.length) return null;
  const out: Region[] = [];
  for (const [i, r] of regions.entries()) {
    // Figma doesn't promise the two lists match, so the outline has to hold all of the region's corners.
    const box = geometryBox(() => [paths[i]!]), corners = r.loops.flatMap((l) => l.flatMap((s) => [network.segments[s]!.start, network.segments[s]!.end])).map((v) => network.vertices[v]!);
    if (!box || !corners.every((v) => within({ x0: v.x, y0: v.y, x1: v.x, y1: v.y }, grown(box, 0.5)))) return null;
    out.push({ fills: r.fills ?? [], paths: [paths[i]!] });
  }
  return out;
}

/** The layers a node's own fills and strokes need, bottom to top. With a `region`, only that part's fills. */
async function paintParts(n: Node, c: Context, region?: Region): Promise<PaintParts> {
  const out: PaintParts = { fills: [], strokes: [], unsupported: null };
  const matrix = documentMatrix(n, c);
  const paints = region ? region.fills : n.fills;
  if (paints && !Array.isArray(paints)) out.unsupported = "its regions have different fills";
  const fills = Array.isArray(paints) ? (paints as Paint[]).filter(VISIBLE_PAINT) : [];
  // Nothing shows through an opaque fill, so the ones under it would only be extra layers.
  const covers = (p: Paint) => (p.opacity ?? 1) === 1 && isPlainBlend(p.blendMode) && (p.type === "SOLID" || (p.type === "GRADIENT_LINEAR" && p.gradientStops.every((s) => s.color.a === 1)));
  fills.splice(0, Math.max(0, fills.map(covers).lastIndexOf(true)));
  const outline: Outline = { paths: region?.paths ?? shapePaths(n), matrix };
  const shape = liveShape(n, c), live = shape ? { live: shape } : {};
  if (outline.paths.length) {
    for (const [i, p] of fills.entries()) {
      const layer = await paintLayer(p, fills.length > 1 ? `Fill ${i + 1}` : "Fill", outline, n, c);
      if (layer) out.fills.push(layer.kind === "shape" ? { ...layer, ...live } : layer);
      else out.unsupported = `${paintName(p)} fill`;
    }
  }

  const one = out.unsupported ? null : stackedFills(out.fills);
  if (one) out.fills = [one];
  if (region) return out;

  const strokes = flatStrokes((n.strokes ?? []).filter(VISIBLE_PAINT));
  if (n.strokeWeight === 0) return out;
  const along = strokePaths(n);
  for (const [i, p] of strokes.entries()) {
    const name = strokes.length > 1 ? `Stroke ${i + 1}` : "Stroke";
    const simple = simpleStroke(n, p, c, hasEnds(n));
    if (simple && along) {
      if (along.open) simple.align = "CENTER";
      // Nothing else is on this layer, so the layer's own opacity can carry the stroke's.
      out.strokes.push({ ...part(name, simple.opacity), kind: "shape", outline: { paths: along.paths, matrix }, ...(along.open ? {} : live), stroke: { ...simple, opacity: 1 } });
      continue;
    }
    const outlined: Outline = { paths: toPaths(n.strokeGeometry), matrix };
    if (!outlined.paths.length) continue; // e.g. every side set to 0
    const layer = await paintLayer(p, name, outlined, n, c);
    if (layer) out.strokes.push(layer);
    else out.unsupported = `${paintName(p)} stroke`;
  }

  // Photoshop's shapes hold one stroke, so the lowest one joins the fill right under it.
  const fill = out.fills[out.fills.length - 1], stroke = out.strokes[0];
  if (!out.unsupported && along && !along.open && fill?.kind === "shape" && fill.fill && fill.blend === "NORMAL" && stroke?.kind === "shape" && stroke.stroke) {
    const { align, width } = stroke.stroke;
    const inset = (align === "INSIDE" ? width : align === "CENTER" ? width / 2 : 0) / c.scale;
    // A frame that clips draws its stroke over its children, so it can only move below ones it doesn't meet.
    if (!(await strokeCovered(n, c, inset))) {
      const filled = { ...fill, fill: fill.fill };
      out.strokes.shift();
      const joined = joinStroke(filled, stroke.stroke, stroke.opacity, FILL_SENSITIVE.includes(n.blendMode ?? ""));
      if (joined) out.fills[out.fills.length - 1] = joined;
      else out.fills.push(stroke);
    }
  }
  return out;
}

/** Blend modes that Photoshop's Fill setting changes in a different way from Opacity. */
const FILL_SENSITIVE = ["COLOR_BURN", "LINEAR_BURN", "COLOR_DODGE", "LINEAR_DODGE", "DIFFERENCE"];

/** Photoshop's Fill leaves a shadow at full strength, where in Figma a fainter layer casts a fainter one. */
const castBy = (layer: LayerModel, effects: EffectModel[]): EffectModel[] =>
  layer.fillOpacity === undefined || layer.fillOpacity === 1 ? effects : effects.map((e) => ({ ...e, opacity: e.opacity * layer.fillOpacity! }));

/** Puts a node's own settings on the one layer that stands for it. */
function merge(layer: LayerModel, own: Look): LayerModel {
  const plain = own.blend === "PASS_THROUGH" || own.blend === "NORMAL";
  const blend = plain ? layer.blend : own.blend;
  // A fill's own opacity is Photoshop's Fill, unless that would leave a shadow or stroke at full strength.
  const bare = layer.kind === "pixels" || (layer.kind === "shape" && !layer.stroke && !layer.edge && !layer.overlays);
  if (bare && layer.opacity < 1 && !own.effects.length && !FILL_SENSITIVE.includes(blend)) return { ...layer, ...own, blend, fillOpacity: layer.opacity };
  return { ...layer, ...own, effects: castBy(layer, own.effects), opacity: own.opacity * layer.opacity, blend };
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

/** A vector with differently filled regions, as one shape for each. They only share a group if the vector has a look of its own. */
async function convertRegions(n: Node, regions: Region[], depth: number, c: Context): Promise<LayerModel[] | null> {
  if ((n.strokes ?? []).some(VISIBLE_PAINT)) return null;
  const layers: LayerModel[] = [];
  for (const [i, r] of regions.entries()) {
    const { fills, unsupported } = await paintParts(n, c, r);
    if (unsupported) return null;
    layers.push(...fills.map((l) => ({ ...l, name: `${n.name} ${i + 1}` })));
  }
  const own = base(n, c);
  if (own.opacity === 1 && isPlainBlend(own.blend) && !own.effects.length) return layers.map((l) => ({ ...l, visible: own.visible, locked: own.locked }));
  return group(own, layers, depth, n, c);
}

/** A Stroke layer style lies over an inner shadow, like Figma's stroke; a shape's own stroke lies under it. */
function strokeOnTop(l: LayerModel, own: Look): LayerModel {
  if (l.kind !== "shape" || !l.fill || !l.stroke || l.stroke.dashes.length || l.stroke.gradient || !own.effects.some((e) => e.kind === "inner")) return l;
  const { stroke, ...rest } = l;
  return { ...rest, edge: stroke };
}

async function convertShape(n: Node, depth: number, c: Context): Promise<LayerModel[]> {
  const regions = n.fills && !Array.isArray(n.fills) ? regionsOf(n) : null;
  const split = regions && (await convertRegions(n, regions, depth, c));
  if (split) return split;
  const { fills, strokes, unsupported } = await paintParts(n, c);
  if (unsupported) {
    const image = await asImage(n, c, unsupported);
    if (image) return [image];
    c.warn(n, `lost its ${unsupported}: hidden layers can't be turned into images`);
  }
  const layers = [...fills, ...strokes];
  if (!layers.length) return [];
  const own = base(n, c);
  if (layers.length === 1) return [merge(strokeOnTop(layers[0]!, own), own)];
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

/** Figma's SVG of a text layer, which holds the real baselines. */
interface TextPicture {
  svg: string;
  toLocal: Mat; // from the SVG to the text box at 1x
  width: number;
  height: number;
  // A parent that cuts the text also cuts its render bounds, and then they no longer are the SVG's origin.
  cutX: boolean;
  cutY: boolean;
  placed: boolean; // not cut in a way that moves the baselines
}

/** Null for anything hidden, which Figma can't export. */
function textPicture(n: Node, c: Context): Promise<TextPicture | null> {
  const read = async (): Promise<TextPicture | null> => {
    const rb = n.absoluteRenderBounds, back = invert(toMat(n.absoluteTransform));
    if (!rb || !back) return null;
    const svg = await n.exportAsync({ format: "SVG_STRING", svgOutlineText: false }).catch(() => "");
    if (!svg) return null;
    const size = /<svg[^>]*?\swidth="([\d.]+)"[^>]*?\sheight="([\d.]+)"/.exec(svg);
    const width = size ? Number(size[1]) : rb.width, height = size ? Number(size[2]) : rb.height;
    // The SVG's origin is the top left of what the layer draws.
    const cutX = Math.abs(width - rb.width) > 1.5, cutY = Math.abs(height - rb.height) > 1.5;
    return { svg, toLocal: mul(back, [1, 0, 0, 1, rb.x, rb.y]), width, height, cutX, cutY, placed: !cutY && !(cutX && toMat(n.absoluteTransform)[1] !== 0) };
  };
  const known = c.pictures.get(n.id) ?? read().catch(() => null);
  c.pictures.set(n.id, known);
  return known;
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
    const stroke = n.strokeWeight === 0 || p.type !== "SOLID" ? null : simpleStroke(n, p, c, true);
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
  const drawn = t.characters.trim() ? await textPicture(n, c) : null;
  if (drawn?.placed) {
    model.svg = drawn.svg;
    model.svgMatrix = mul([s, 0, 0, s, 0, 0], drawn.toLocal);
  }
  return [model];
}

/** A mask simple enough to be Photoshop paths. */
function vectorMaskOf(n: Node, c: Context, type: MaskType = n.maskType ?? "ALPHA"): Outline | null {
  if (n.type === "GROUP") {
    // A group around one shape, as in every pasted SVG with a clip path, masks like the shape.
    const kids = ((n.children ?? []) as readonly Node[]).filter((k) => k.visible);
    return kids.length === 1 && (type === "VECTOR" || ((n.opacity ?? 1) === 1 && !activeEffects(n).length)) ? vectorMaskOf(kids[0]!, c, type) : null;
  }
  if (!SHAPES.has(n.type) || type === "LUMINANCE") return null;
  const paths = shapePaths(n);
  if (!paths.length) return null;
  const outline = { paths, matrix: documentMatrix(n, c) };
  if (type === "VECTOR") return outline;
  const fills = Array.isArray(n.fills) ? (n.fills as Paint[]).filter(VISIBLE_PAINT) : [];
  const solid = fills.some((p) => p.type === "SOLID" && (p.opacity ?? 1) === 1);
  return solid && !(n.strokes ?? []).some(VISIBLE_PAINT) && !activeEffects(n).length && (n.opacity ?? 1) === 1 ? outline : null;
}

/** Is a mask an upright box with all it covers inside it? Pasted SVGs are full of these. */
async function cutsNothing(clip: Outline, covered: Node[], c: Context): Promise<boolean> {
  const paths = parseOutline(clip), box = pathBounds(paths), live = shapeFromPath(paths), s = c.scale;
  if (!box || live?.type !== "rect" || live.radii.some((r) => r > 0)) return false;
  const space: Mat = [s, 0, 0, s, -c.origin.x * s, -c.origin.y * s];
  for (const k of covered) {
    if (k.visible && !(await paintAreas(k, space, c, "psd")).every((a) => within(extent(a), grown(box, 0.05)))) return false;
  }
  return true;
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
    const clip = vectorMaskOf(kid, c);
    const under: Node[] = [];
    for (let k = i + 1; k < kids.length && !(kids[k]!.isMask && kids[k]!.visible); k++) under.push(kids[k]!);
    if (clip && (await cutsNothing(clip, under, c))) continue; // the layers above it need no group
    while (i + 1 < kids.length && !(kids[i + 1]!.isMask && kids[i + 1]!.visible)) covered.push({ kid: kids[++i]!, layers: await convert(kids[i]!, depth + 1, c) });
    const masked = stacked(n, covered);
    if (!masked.length) continue;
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

/**
 * A container's own paint and children, bottom to top, without the group around them. `clip` is the mask
 * its content needs, and comes back if that group should carry it.
 */
async function contents(n: Node, depth: number, c: Context, { fills, strokes, unsupported }: PaintParts, clip?: Outline): Promise<{ layers: LayerModel[]; clip?: Outline }> {
  if (unsupported) c.warn(n, `lost its ${unsupported}: turning the frame into an image would lose its layers`);
  // The mask would cut off a stroke that reaches outside the frame, so then only the children are masked.
  const apart = !!clip && strokeOutside(n) && depth < MAX_GROUP_DEPTH;
  const children = await convertChildren(n, apart ? depth + 1 : depth, c);
  const content = apart && children.length ? group(part(`${n.name} content`, 1, "PASS_THROUGH"), children, depth, n, c, { clip })! : children;
  // A frame that clips draws its stroke over its children; any other frame draws it underneath.
  const layers = n.clipsContent ? [...fills, ...content, ...strokes] : [...fills, ...strokes, ...content];
  return clip && !apart ? { layers, clip } : { layers };
}

const strokeOutside = (n: Node) => n.strokeAlign !== "INSIDE" && (n.strokes ?? []).some(VISIBLE_PAINT);

const isPlainBlend = (blend: string | undefined) => !blend || blend === "PASS_THROUGH" || blend === "NORMAL";

/** Does anything in here blend with what lies below it? Then a group set to Normal shows it differently from no group. */
const blends = (n: Node): boolean =>
  (Array.isArray(n.fills) && (n.fills as Paint[]).some((p) => !isPlainBlend(p.blendMode))) ||
  (n.children ?? []).some((k) => !isPlainBlend((k as Node).blendMode) || blends(k as Node));

/**
 * Would a frame's shadows look different without the content that reaches outside it, whether or not the frame
 * clips? A small bit sticking out, like a dot on a card's edge, disappears in a soft shadow.
 */
async function shapesShadow(n: Node, effects: EffectModel[], c: Context): Promise<boolean> {
  const space = invert(toMat(n.absoluteTransform));
  if (!space) return true;
  const size = (b: Box | null) => (b ? Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0) : 0);
  const whole: Box = { x0: 0, y0: 0, x1: n.width, y1: n.height };
  const corners = fitRadii(n.width, n.height, cornerRadii(n)).reduce((sum, r) => sum + (1 - Math.PI / 4) * r * r, 0);
  let area = 0;
  for (const a of await childAreas(n, space, c, "psd")) {
    if (!outside(a, n, 0, true)) continue;
    const past = size(extent(a)) - size(cut(extent(a), whole));
    area += past > TOUCH ? past : Math.min(corners, size(extent(a))); // only past a rounded corner
  }
  if (!area) return false;
  // A blurred dot is at most its area spread over the blur's: 2 * pi * deviation squared.
  const darker = effects.reduce((sum, e) => sum + e.opacity * Math.min(1, area / (2 * Math.PI * Math.max(e.blur / c.scale / 2, 0.1) ** 2)), 0);
  return darker > FAINT_SHADOW;
}

/** How much darker, as an opacity, a shadow may get at one point before anybody would see it. */
const FAINT_SHADOW = 0.05;

/**
 * Can a frame do without a group, as a shape with its children loose above it? Only if that looks the same.
 * A drop shadow can move to the shape if the shape is (nearly) opaque and holds all the content, so that the
 * frame and its shape have the same silhouette. An inner shadow can't: on the shape it would lie under the children.
 */
async function looseFrame(n: Node, own: Look, { fills, strokes }: PaintParts, c: Context): Promise<boolean> {
  if (!isFrame(n) || own.opacity < 1 || !isPlainBlend(own.blend) || (own.blend === "NORMAL" && blends(n))) return false;
  if (!own.effects.length) return true;
  const fill = fills[0];
  if (fills.length !== 1 || strokes.length || fill?.kind !== "shape" || !fill.fill || fill.blend !== "NORMAL") return false;
  const faintest = fill.fill.type === "solid" ? fill.fill.alpha ?? 1 : Math.min(...fill.fill.stops.map((s) => s.alpha));
  return fill.opacity * (fill.fillOpacity ?? 1) * faintest >= NEARLY_OPAQUE && own.effects.every((e) => e.kind === "drop") && !(await shapesShadow(n, own.effects, c));
}

/**
 * How opaque a frame must be to cast its content's shadow as well. Its content makes it denser where they
 * overlap, which changes a shadow by at most this much less than 1, and mostly underneath the frame.
 */
const NEARLY_OPAQUE = 0.8;

/** A group-less frame's paint, named after the frame and carrying its shadows. See `looseFrame`. */
function framePaint(own: Look, paint: PaintParts): PaintParts {
  const single = paint.fills.length + paint.strokes.length === 1;
  const named = <T extends LayerModel>(l: T): T => ({ ...l, name: single || l.name === "Fill" ? own.name : `${own.name} ${l.name.toLowerCase()}` });
  const fills = paint.fills.map(named);
  if (own.effects.length) fills[0] = { ...fills[0]!, effects: castBy(fills[0]!, own.effects) };
  return { ...paint, fills, strokes: paint.strokes.map(named) };
}

async function convertContainer(n: Node, depth: number, c: Context): Promise<LayerModel[]> {
  const unsupported = textNodesIn(n).length ? null : unsupportedFill(n);
  const flat = unsupported && (await asImage(n, c, unsupported));
  if (flat) return [flat];
  // Nothing inside: the frame is just a shape, whatever its settings.
  if (isFrame(n) && !(n.children ?? []).some((k) => k.visible || c.includeHidden)) return convertShape(n, depth, c);
  const own = base(n, c);
  const clip: Outline | undefined = (await clipNeeded(n, c)) ? { paths: shapePaths(n), matrix: documentMatrix(n, c) } : undefined;
  const paint = await paintParts(n, c);
  if (!clip && (await looseFrame(n, own, paint, c))) {
    const { layers } = await contents(n, depth, c, framePaint(own, paint));
    return layers.map((l) => ({ ...l, visible: l.visible && own.visible, locked: l.locked || own.locked }));
  }
  const plain = own.opacity === 1 && isPlainBlend(own.blend) && !own.effects.length && !clip;
  if (depth >= MAX_GROUP_DEPTH && !plain) {
    const image = await asImage(n, c, tooDeep);
    if (image) return [image];
  }
  // Contents that stay in this group are one level down; dissolved ones stay where they are.
  const inner = Math.min(depth + 1, MAX_GROUP_DEPTH);
  // Photoshop draws a group's inner shadow over everything in it, Figma draws the frame's stroke over the shadow.
  const above = n.clipsContent && own.opacity === 1 && isPlainBlend(own.blend) && own.effects.some((e) => e.kind === "inner") && paint.fills.length && !strokeOutside(n);
  const { layers, clip: mask } = await contents(n, inner, c, above ? { ...paint, strokes: [] } : paint, clip);
  const grouped = group(own, layers, depth, n, c, mask ? { clip: mask } : {});
  if (grouped && !above) return grouped;
  if (grouped) return [...grouped, ...paint.strokes.map((l) => ({ ...l, name: `${own.name} ${l.name.toLowerCase()}`, visible: l.visible && own.visible, locked: l.locked || own.locked }))];
  // Too deep, has a look of its own, and hidden, so Figma can't draw it: keep the layers, lose the look.
  c.warn(n, "lost its group opacity, effects or clipping: hidden layers can't be turned into images");
  return group({ ...own, opacity: 1, blend: "PASS_THROUGH", effects: [] }, layers, depth, n, c)!;
}

/**
 * A blurred shape as a live shape with Photoshop's own soft edge (Properties > Masks > Feather), or null if
 * that can't show it. Measured in Photoshop 2020: a Feather of r is a blur with a standard deviation of r, and
 * it softens the shape's stroke as well.
 */
async function featheredShape(n: Node, depth: number, c: Context): Promise<LayerModel[] | null> {
  const empty = isFrame(n) && !(n.children ?? []).some((k) => k.visible || c.includeHidden);
  const blur = activeEffects(n).filter((e) => e.type !== "DROP_SHADOW" && e.type !== "BACKGROUND_BLUR");
  if ((!SHAPES.has(n.type) && !empty) || blur.length !== 1 || blur[0]!.type !== "LAYER_BLUR" || (blur[0] as { blurType?: string }).blurType === "PROGRESSIVE") return null;
  const feather = (blur[0] as BlurEffect).radius * LAYER_BLUR * c.scale;
  if (feather > MAX_FEATHER) return null;
  const warnings: [{ name: string }, string][] = [];
  const layers = await convertShape(n, depth, { ...c, warn: (at, text) => void warnings.push([at, text]) });
  if (!layers.length) return []; // nothing to blur
  const [shape] = layers;
  // A Stroke layer style would follow the soft edge instead of being softened.
  if (layers.length !== 1 || shape?.kind !== "shape" || shape.edge) return null;
  for (const w of warnings) c.warn(...w);
  return [{ ...shape, feather }];
}

async function convertNode(n: Node, depth: number, c: Context): Promise<LayerModel[]> {
  if (n.type === "SLICE") return [];
  const effects = activeEffects(n);
  if (effects.some((e) => e.type === "BACKGROUND_BLUR")) c.warn(n, "background blur was dropped");
  const hard = effects.find((e) => e.type !== "BACKGROUND_BLUR" && !isShadow(e));
  if (hard) {
    const soft = await featheredShape(n, depth, c);
    if (soft) return soft;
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

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A frame's own bounds; for anything else, everything it draws. */
function documentArea(n: Node): Bounds | null {
  return isFrame(n) ? n.absoluteBoundingBox : n.absoluteRenderBounds ?? n.absoluteBoundingBox;
}

const documentSize = (a: Bounds, scale: number, frame: boolean) => {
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
  const clip: Outline | undefined = (await clipNeeded(n, c, tilted(n))) ? { paths: shapePaths(n), matrix: documentMatrix(n, c) } : undefined;
  const paint = await paintParts(n, c);
  const loose = own.effects.length > 0 && !clip && (await looseFrame(n, own, paint, c));
  const wrap = own.opacity < 1 || (own.effects.length > 0 && !loose) || (clip && !strokeOutside(n));
  const { layers, clip: mask } = await contents(n, wrap ? 1 : 0, c, wrap ? paint : framePaint(loose ? own : { ...own, effects: [] }, paint), clip);
  return wrap ? group({ ...own, visible: true }, layers, 0, n, c, mask ? { clip: mask } : {})! : layers;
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
      const c: Context = { scale, origin: { x: area.x, y: area.y }, includeHidden, images: new Map(), sentImages, pictures: new Map(), warn };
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
