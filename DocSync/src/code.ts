// Main thread: turns each selected frame into a plain item tree plus PNGs and streams both to the UI,
// which builds the document. Strictly read-only on the user's file.
import type { Align, BoxItem, Color, FrameDoc, FrameInfo, ImageItem, Item, MainToUi, Para, Pictures, Run, Stroke, TextItem, UiToMain } from './model';
import { nest } from './nest';

const EXPORTABLE = new Set(['FRAME', 'COMPONENT', 'INSTANCE', 'GROUP', 'SECTION']);
const MAX_PICTURE_PX = 2400;

let busy = false;

figma.showUI(__html__, { width: 400, height: 660, themeColors: true });

function send(msg: MainToUi): void {
  figma.ui.postMessage(msg);
}

// ---- Selection --------------------------------------------------------------

/** Selected nodes in canvas reading order (top to bottom, then left to right). */
function selectedNodes(): SceneNode[] {
  const nodes = figma.currentPage.selection.filter((n) => EXPORTABLE.has(n.type));
  return nodes.sort((a, b) => {
    const dy = a.absoluteTransform[1][2] - b.absoluteTransform[1][2];
    return Math.abs(dy) > 1 ? dy : a.absoluteTransform[0][2] - b.absoluteTransform[0][2];
  });
}

const thumbed = new Set<string>();

async function publishSelection(): Promise<void> {
  const nodes = selectedNodes();
  const frames: FrameInfo[] = nodes.map((n) => ({ id: n.id, name: n.name, width: Math.round(n.width), height: Math.round(n.height) }));
  send({ type: 'selection', frames });
  for (const n of nodes) {
    if (thumbed.has(n.id)) continue;
    thumbed.add(n.id);
    try {
      send({ type: 'thumb', id: n.id, bytes: await n.exportAsync({ format: 'PNG', constraint: { type: 'WIDTH', value: 96 } }) });
    } catch {
      /* thumbnails are optional */
    }
  }
}

figma.on('selectionchange', () => void publishSelection());
figma.on('currentpagechange', () => void publishSelection());

// ---- Paint ------------------------------------------------------------------

type Paints = ReadonlyArray<Paint> | PluginAPI['mixed'] | undefined;

const hex2 = (v: number): string => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0').toUpperCase();
const toColor = (c: RGB, alpha: number): Color => ({ hex: hex2(c.r) + hex2(c.g) + hex2(c.b), alpha });

/** Visible paints, topmost first (Figma lists them bottom first). */
function visible(paints: Paints): Paint[] {
  if (!paints || paints === figma.mixed) return [];
  return paints.filter((p) => p.visible !== false && (p.opacity ?? 1) > 0.01).reverse();
}

/** Documents only have flat colours, so a gradient becomes the average of its stops. */
function flatColor(paints: Paints, opacity: number): Color | undefined {
  for (const p of visible(paints)) {
    if (p.type === 'SOLID') return toColor(p.color, (p.opacity ?? 1) * opacity);
    if ('gradientStops' in p && p.gradientStops.length) {
      const n = p.gradientStops.length;
      const sum = (k: 'r' | 'g' | 'b' | 'a'): number => p.gradientStops.reduce((acc, s) => acc + s.color[k], 0) / n;
      return toColor({ r: sum('r'), g: sum('g'), b: sum('b') }, sum('a') * (p.opacity ?? 1) * opacity);
    }
  }
  return undefined;
}

const imagePaint = (paints: Paints): ImagePaint | undefined => visible(paints).find((p): p is ImagePaint => p.type === 'IMAGE');

function strokeOf(node: SceneNode, opacity: number): Stroke | undefined {
  if (!('strokes' in node)) return undefined;
  const color = flatColor(node.strokes, opacity);
  if (!color) return undefined;
  if ('strokeTopWeight' in node) {
    const s = { color, top: node.strokeTopWeight, right: node.strokeRightWeight, bottom: node.strokeBottomWeight, left: node.strokeLeftWeight };
    return s.top + s.right + s.bottom + s.left > 0 ? s : undefined;
  }
  const w = typeof node.strokeWeight === 'number' ? node.strokeWeight : 0;
  return w > 0 ? { color, top: w, right: w, bottom: w, left: w } : undefined;
}

const isBlurred = (node: SceneNode): boolean => 'effects' in node && node.effects.some((e) => e.visible && e.type === 'LAYER_BLUR' && e.radius > 4);

// ---- Text -------------------------------------------------------------------

function weightedFont(font: FontName, weight: number): { font: string; bold: boolean; italic: boolean } {
  // Word and Google Docs only switch regular/bold; other weights are families of their own ("Inter Light").
  const suffix: Record<number, string> = { 100: 'Thin', 200: 'ExtraLight', 300: 'Light', 500: 'Medium', 800: 'ExtraBold', 900: 'Black' };
  const s = suffix[weight];
  return { font: s ? `${font.family} ${s}` : font.family, bold: weight === 600 || weight === 700, italic: /italic|oblique/i.test(font.style) };
}

const titleCase = (t: string): string => t.toLowerCase().replace(/(^|\s)(\S)/g, (_m, sp: string, ch: string) => sp + ch.toUpperCase());

const SOFT_BREAK = String.fromCharCode(0x2028);

function textItem(node: TextNode, base: ItemBase, opacity: number): TextItem | null {
  if (!node.characters.trim()) return null;
  const paras: Para[] = [{ runs: [] }];
  let tallest = 0;
  const segments = node.getStyledTextSegments(['fontName', 'fontSize', 'fontWeight', 'fills', 'textDecoration', 'textCase', 'letterSpacing', 'lineHeight', 'hyperlink', 'listOptions', 'indentation']);
  for (const s of segments) {
    const lh = s.lineHeight.unit === 'AUTO' ? undefined : s.lineHeight.unit === 'PIXELS' ? s.lineHeight.value / s.fontSize : s.lineHeight.value / 100;
    tallest = Math.max(tallest, (lh ?? 1.25) * s.fontSize);
    const style: Omit<Run, 'text'> = {
      ...weightedFont(s.fontName, s.fontWeight),
      sizePx: s.fontSize,
      color: flatColor(s.fills, opacity) ?? { hex: '000000', alpha: 1 },
      underline: s.textDecoration === 'UNDERLINE',
      strike: s.textDecoration === 'STRIKETHROUGH',
      caps: s.textCase === 'UPPER' ? 'all' : s.textCase === 'SMALL_CAPS' || s.textCase === 'SMALL_CAPS_FORCED' ? 'small' : 'none',
      letterSpacingPx: s.letterSpacing.unit === 'PIXELS' ? s.letterSpacing.value : (s.letterSpacing.value / 100) * s.fontSize,
    };
    if (s.hyperlink?.type === 'URL') style.url = s.hyperlink.value;
    const text = s.textCase === 'LOWER' ? s.characters.toLowerCase() : s.textCase === 'TITLE' ? titleCase(s.characters) : s.characters;
    text.split('\n').forEach((part, i) => {
      if (i > 0) paras.push({ runs: [] });
      const para = paras[paras.length - 1]!;
      if (!part) {
        // Remember the size of empty lines so they keep their height.
        if (para.runs.length === 0) para.runs.push({ text: '', ...style });
        return;
      }
      para.runs = para.runs.filter((r) => r.text);
      para.runs.push({ text: part.split(SOFT_BREAK).join('\n'), ...style });
      if (lh !== undefined) para.lineHeight = Math.max(para.lineHeight ?? 0, lh);
      if (s.listOptions.type !== 'NONE') para.list = { ordered: s.listOptions.type === 'ORDERED', level: Math.max(0, s.indentation - 1) };
    });
  }
  for (const p of paras) typedBullet(p);
  const align = ({ LEFT: 'left', CENTER: 'center', RIGHT: 'right', JUSTIFIED: 'justify' } as Record<string, Align>)[node.textAlignHorizontal] ?? 'left';
  return {
    kind: 'text',
    ...base,
    paras,
    align,
    singleLine: paras.length === 1 && node.height < tallest * 1.7,
    paragraphSpacingPx: typeof node.paragraphSpacing === 'number' ? node.paragraphSpacing : 0,
  };
}

/** "• item" typed by hand becomes a real bullet. */
function typedBullet(p: Para): void {
  const first = p.runs[0];
  const m = first && !p.list ? /^\s*[•●▪◦‣]\s*/.exec(first.text) : null;
  if (!first || !m || p.runs.map((r) => r.text).join('').length === m[0].length) return;
  first.text = first.text.slice(m[0].length);
  p.list = { ordered: false, level: 0 };
}

// ---- Layers -> items --------------------------------------------------------

type ItemBase = Pick<Item, 'id' | 'name' | 'x' | 'y' | 'w' | 'h'>;

interface Ctx {
  origin: { x: number; y: number };
  clip: { x: number; y: number; width: number; height: number } | null;
  nodes: Map<string, SceneNode>;
  notes: Set<string>;
}

const containsText = (node: SceneNode): boolean => {
  if (!node.visible) return false;
  if (node.type === 'TEXT') return node.characters.trim().length > 0;
  return 'children' in node && node.children.some(containsText);
};

/** Degrees the node is turned on the canvas, 0..180. */
const tilt = (node: SceneNode): number => Math.abs((Math.atan2(node.absoluteTransform[1][0], node.absoluteTransform[0][0]) * 180) / Math.PI);

function convert(ctx: Ctx, node: SceneNode, inherited: number): Item | null {
  if (!node.visible) return null;
  const opacity = inherited * ('opacity' in node ? node.opacity : 1);
  if (opacity < 0.02) return null;
  const text = containsText(node);
  // Text is measured by its box, pictures by everything they paint (shadows included).
  const b = text ? node.absoluteBoundingBox : ('absoluteRenderBounds' in node && node.absoluteRenderBounds) || node.absoluteBoundingBox;
  if (!b) return null;
  const c = ctx.clip;
  if (c && (b.x >= c.x + c.width || b.x + b.width <= c.x || b.y >= c.y + c.height || b.y + b.height <= c.y)) return null;
  const base: ItemBase = { id: node.id, name: node.name, x: b.x - ctx.origin.x, y: b.y - ctx.origin.y, w: b.width, h: b.height };
  ctx.nodes.set(node.id, node);

  if (text) {
    if (tilt(node) > 8) {
      ctx.notes.add(`“${node.name}” is rotated, so it was placed as a picture.`);
      return picture(node, base, opacity);
    }
    if (node.type === 'TEXT') return textItem(node, base, opacity);
    if ('children' in node) {
      if (node.children.some((k) => k.visible && 'isMask' in k && k.isMask)) {
        ctx.notes.add(`“${node.name}” uses a mask, so it was placed as a picture.`);
        return picture(node, base, opacity);
      }
      return container(ctx, node, base, opacity);
    }
  }
  const line = lineItem(node, base, opacity);
  if (line) return line;
  return isEmpty(node) ? null : picture(node, base, opacity);
}

function container(ctx: Ctx, node: SceneNode & ChildrenMixin, base: ItemBase, opacity: number): BoxItem {
  const box: BoxItem = { kind: 'box', ...base, children: convertAll(ctx, node.children, opacity) };
  if (!('fills' in node)) return box;
  if (imagePaint(node.fills)) box.backdrop = `fill:${node.id}`;
  else {
    const fill = flatColor(node.fills, opacity);
    if (fill) box.fill = fill;
  }
  const stroke = strokeOf(node, opacity);
  if (stroke) box.stroke = stroke;
  return box;
}

function convertAll(ctx: Ctx, nodes: ReadonlyArray<SceneNode>, opacity: number): Item[] {
  return nodes.map((n) => convert(ctx, n, opacity)).filter((i): i is Item => i !== null);
}

function isEmpty(node: SceneNode): boolean {
  if ('children' in node && node.children.some((c) => c.visible && !isEmpty(c))) return false;
  const paints = ('fills' in node ? (node.fills === figma.mixed ? 1 : visible(node.fills).length) : 0) + ('strokes' in node ? visible(node.strokes).length : 0);
  return paints === 0;
}

function picture(node: SceneNode, base: ItemBase, opacity: number): ImageItem {
  const plain = node.type === 'RECTANGLE' || node.type === 'ELLIPSE' || ('children' in node && node.children.every((c) => isEmpty(c) || !c.visible));
  const fills = 'fills' in node ? node.fills : undefined;
  const item: ImageItem = { kind: 'image', ...base, picture: !plain && 'children' in node, blurred: isBlurred(node) };
  if (imagePaint(fills)) item.picture = true;
  const fill = flatColor(fills, opacity);
  if (fill) item.fill = fill;
  const stroke = plain ? strokeOf(node, opacity) : undefined;
  if (stroke) item.stroke = stroke;
  return item;
}

/** Straight thin lines (LINE, flat vectors or hairline rectangles) become rules and table borders. */
function lineItem(node: SceneNode, base: ItemBase, opacity: number): Item | null {
  if (!['LINE', 'RECTANGLE', 'VECTOR', 'FRAME'].includes(node.type) || isEmpty(node)) return null;
  if ('children' in node && node.children.length) return null;
  const thin = Math.min(base.w, base.h);
  const long = Math.max(base.w, base.h);
  if (thin > 4 || long < 24 || long < thin * 8) return null;
  if ('fills' in node && imagePaint(node.fills)) return null;
  const color = ('strokes' in node ? flatColor(node.strokes, opacity) : undefined) ?? ('fills' in node ? flatColor(node.fills, opacity) : undefined);
  if (!color) return null;
  return { kind: 'line', ...base, dir: base.w >= base.h ? 'h' : 'v', color, weight: Math.max(0.5, thin) };
}

// ---- Pictures ---------------------------------------------------------------

/** Image keys still in use after nesting; shapes that became backgrounds need no PNG. */
function pictureKeys(items: Item[], out: Map<string, Item>): void {
  for (const i of items) {
    if (i.kind === 'image') out.set(i.id, i);
    if (i.kind === 'box') {
      if (i.backdrop) out.set(i.backdrop, i);
      pictureKeys(i.children, out);
    }
  }
}

async function loadPictures(ctx: Ctx, items: Item[]): Promise<Pictures> {
  const keys = new Map<string, Item>();
  pictureKeys(items, keys);
  const pictures: Pictures = {};
  for (const [key, item] of keys) {
    try {
      if (key.startsWith('fill:')) {
        const node = ctx.nodes.get(key.slice(5));
        const paint = node && 'fills' in node ? imagePaint(node.fills) : undefined;
        const image = paint?.imageHash ? figma.getImageByHash(paint.imageHash) : null;
        if (!image) throw new Error('no image');
        pictures[key] = { bytes: await image.getBytesAsync(), cropAspect: item.w / item.h };
      } else {
        const scale = Math.min(3, MAX_PICTURE_PX / Math.max(item.w, item.h, 1));
        pictures[key] = { bytes: await ctx.nodes.get(key)!.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: Math.max(0.05, Math.min(scale, item.w > 800 ? 2 : 3)) } }) };
      }
    } catch {
      ctx.notes.add(`“${item.name}” could not be exported and was left out.`);
    }
  }
  return pictures;
}

// ---- Export -----------------------------------------------------------------

async function buildFrame(node: SceneNode): Promise<{ doc: FrameDoc; pictures: Pictures; notes: string[] }> {
  const box = node.absoluteBoundingBox;
  if (!box) throw new Error(`“${node.name}” has no size.`);
  const ctx: Ctx = { origin: box, clip: 'clipsContent' in node && node.clipsContent ? box : null, nodes: new Map(), notes: new Set() };
  const root = { kind: 'box', id: node.id, name: node.name, x: 0, y: 0, w: box.width, h: box.height } as const;
  ctx.nodes.set(node.id, node);
  const children = 'children' in node ? convertAll(ctx, node.children, 1) : [];
  const dropped: string[] = [];
  let items = nest(children, dropped);
  const doc: FrameDoc = { name: node.name, w: box.width, h: box.height, items };
  const fill = 'fills' in node ? flatColor(node.fills, 1) : undefined;
  if (fill && fill.alpha > 0.02) doc.background = fill;
  if ('fills' in node && imagePaint(node.fills)) {
    items = [{ ...root, backdrop: `fill:${node.id}`, children: items }];
  }
  // A layer covering the whole frame is really the page background.
  const only = items.length === 1 ? items[0]! : null;
  if (only?.kind === 'box' && only.fill && !only.backdrop && only.w >= box.width * 0.98 && only.h >= box.height * 0.98) {
    if (only.fill.alpha > 0.5) doc.background = only.fill;
    items = only.children;
  }
  doc.items = items;
  const pictures = await loadPictures(ctx, items);
  if (dropped.length) ctx.notes.add(`Left out ${dropped.length} decorative shape${dropped.length === 1 ? '' : 's'} behind text in “${node.name}”.`);
  return { doc, pictures, notes: [...ctx.notes] };
}

async function exportFrames(ids: string[]): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    for (let i = 0; i < ids.length; i++) {
      const node = await figma.getNodeByIdAsync(ids[i]!);
      if (!node || !EXPORTABLE.has(node.type)) throw new Error('A selected frame no longer exists.');
      send({ type: 'frame', index: i, total: ids.length, ...(await buildFrame(node as SceneNode)) });
    }
  } catch (e) {
    send({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  } finally {
    busy = false;
  }
}

figma.ui.onmessage = (msg: UiToMain) => {
  if (msg.type === 'ready') void publishSelection();
  else if (msg.type === 'export') void exportFrames(msg.ids);
};
