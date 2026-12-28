// Document blocks -> .docx. Only features that Word AND Google Docs keep editable: paragraphs, headings,
// lists, tables, inline pictures. Runs in the UI iframe and in Node (tests).
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  HeightRule,
  ImageRun,
  LevelFormat,
  LineRuleType,
  PageOrientation,
  Packer,
  Paragraph,
  SectionType,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
} from 'docx';
import type { IBorderOptions, IParagraphOptions, ISectionOptions, ParagraphChild } from 'docx';
import { boundsOf, layout, lineWidth } from './layout';
import type { Block, Cell, Edge, TableBlock } from './layout';
import type { Align, Color, FrameDoc, Item, Para, Rect, Run } from './model';

export interface DocOptions {
  title: string;
  page: 'a4' | 'letter' | 'frame';
  /** Keep body text at a size people can read and edit on paper (at least 10pt). */
  readable: boolean;
  headings: boolean;
  /** Start every frame on a new page. */
  pageBreaks: boolean;
}

/** PNG or JPEG bytes with their pixel size, already cropped. */
export interface ReadyPicture {
  bytes: Uint8Array;
  type: 'png' | 'jpg';
}

type FileChild = Paragraph | Table;

const PAGES = { a4: [595.3, 841.9], letter: [612, 792] } as const;
const MIN_BODY_PT = 10;
/** Word refuses pages larger than 22 inches. */
const MAX_PAGE_PT = 1584;

const twips = (pt: number): number => Math.round(pt * 20);
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

// ---- Colour -----------------------------------------------------------------

const channels = (hex: string): number[] => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** Documents have no transparency: mix with whatever is behind. */
export function blend(c: Color, behind: string): string {
  const b = channels(behind);
  return channels(c.hex)
    .map((v, i) => Math.round(v * c.alpha + b[i]! * (1 - c.alpha)).toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

// ---- Text statistics --------------------------------------------------------

function eachPara(items: Item[], fn: (p: Para) => void): void {
  for (const i of items) {
    if (i.kind === 'text') i.paras.forEach(fn);
    if (i.kind === 'box') eachPara(i.children, fn);
  }
}

const paraText = (p: Para): string => p.runs.map((r) => r.text).join('');
const paraSize = (p: Para): number => Math.max(0, ...p.runs.map((r) => r.sizePx));

/** The size most characters are set in. */
function bodySize(items: Item[]): number {
  const chars = new Map<number, number>();
  eachPara(items, (p) => p.runs.forEach((r) => chars.set(r.sizePx, (chars.get(r.sizePx) ?? 0) + r.text.trim().length)));
  return [...chars].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 16;
}

/** Larger-than-body sizes, ranked: the biggest is Heading 1. */
function headingSizes(items: Item[], body: number): number[] {
  const sizes = new Set<number>();
  eachPara(items, (p) => {
    if (looksLikeHeading(p, body)) sizes.add(paraSize(p));
  });
  return [...sizes].sort((a, b) => b - a);
}

function looksLikeHeading(p: Para, body: number): boolean {
  const text = paraText(p).trim();
  return !p.list && paraSize(p) >= body * 1.2 && text.length > 1 && text.length <= 140 && /\p{L}/u.test(text);
}

// ---- Rendering --------------------------------------------------------------

interface Ctx {
  pictures: Record<string, ReadyPicture>;
  options: DocOptions;
  /** Points per px for boxes and pictures. */
  scale: number;
  /** Points per px for type; larger than `scale` when small text was enlarged. */
  textScale: number;
  body: number;
  headings: number[];
  lists: { next: number };
}

/** What surrounds a block: its background and the room it has, in points. */
interface Env {
  behind: string;
  width: number;
}

const ALIGN: Record<Align, (typeof AlignmentType)[keyof typeof AlignmentType]> = {
  left: AlignmentType.LEFT,
  center: AlignmentType.CENTER,
  right: AlignmentType.RIGHT,
  justify: AlignmentType.JUSTIFIED,
};
const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4] as const;

const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

function runStyle(ctx: Ctx, env: Env, r: Run) {
  let color = blend(r.color, env.behind);
  // White text that sat on a photo would vanish on paper.
  if (contrast(color, env.behind) < 1.3) color = luminance(env.behind) > 0.4 ? '1E1E1E' : 'FFFFFF';
  return {
    font: r.font,
    // Half-points.
    size: Math.max(2, Math.round(r.sizePx * ctx.textScale * 2)),
    bold: r.bold,
    italics: r.italic,
    color,
    ...(r.underline ? { underline: {} } : {}),
    ...(r.strike ? { strike: true } : {}),
    ...(r.caps === 'all' ? { allCaps: true } : r.caps === 'small' ? { smallCaps: true } : {}),
    ...(Math.abs(r.letterSpacingPx * ctx.textScale) >= 0.05 ? { characterSpacing: twips(r.letterSpacingPx * ctx.textScale) } : {}),
  };
}

function runs(ctx: Ctx, env: Env, p: Para): ParagraphChild[] {
  return p.runs
    .filter((r) => r.text)
    .flatMap((r): ParagraphChild[] => {
      const style = runStyle(ctx, env, r);
      const parts = r.text.split('\n').map((text, i) => new TextRun({ ...style, text, ...(i > 0 ? { break: 1 } : {}), ...(RTL.test(text) ? { rightToLeft: true } : {}) }));
      return r.url ? [new ExternalHyperlink({ link: r.url, children: parts })] : parts;
    });
}

/** Figma line height (x font size) -> Word line multiple; a font's own single line is about 1.2x. */
function lineSpacing(p: Para): { line: number; lineRule: typeof LineRuleType.AUTO } {
  const multiple = p.lineHeight === undefined ? 1 : clamp(p.lineHeight / 1.2, 0.8, 3);
  return { line: Math.round(multiple * 240), lineRule: LineRuleType.AUTO };
}

function heading(ctx: Ctx, p: Para): IParagraphOptions {
  if (!ctx.options.headings || !looksLikeHeading(p, ctx.body)) return {};
  const level = ctx.headings.indexOf(paraSize(p));
  return level < 0 ? {} : { heading: HEADINGS[Math.min(level, HEADINGS.length - 1)]! };
}

/** Empty space; also keeps neighbouring tables from fusing together. */
function spacer(pt: number): Paragraph {
  return new Paragraph({ spacing: { before: 0, after: 0, line: Math.max(20, twips(Math.min(pt, 720))), lineRule: LineRuleType.EXACT }, children: [], run: { size: 2 } });
}

function imageRun(ctx: Ctx, key: string, name: string, wPt: number, hPt: number): ImageRun | null {
  const pic = ctx.pictures[key];
  if (!pic) return null;
  return new ImageRun({
    type: pic.type,
    data: pic.bytes,
    // docx wants 96-dpi px.
    transformation: { width: Math.max(1, Math.round((wPt * 96) / 72)), height: Math.max(1, Math.round((hPt * 96) / 72)) },
    altText: { name, title: name, description: name },
  });
}

function render(ctx: Ctx, env: Env, blocks: Block[]): FileChild[] {
  const out: FileChild[] = [];
  const pt = (px: number): number => px * ctx.scale;
  blocks.forEach((b) => {
    const before = twips(Math.min(pt(b.before), 720));
    const indent = { left: twips(pt(b.indentLeft)), right: twips(pt(b.indentRight)) };
    const place = { alignment: ALIGN[b.align], ...(indent.left || indent.right ? { indent } : {}) };
    switch (b.type) {
      case 'text': {
        const instances = new Map<number, number>();
        b.item.paras.forEach((p, i) => {
          const gap = i === 0 ? before : twips(b.item.paragraphSpacingPx * ctx.textScale);
          const first = p.runs[0];
          const opts: IParagraphOptions = {
            ...place,
            ...heading(ctx, p),
            spacing: { before: gap, after: 0, ...lineSpacing(p) },
            ...(RTL.test(paraText(p)) ? { bidirectional: true } : {}),
            // Styles the paragraph mark, so bullets, empty lines and newly typed text match.
            ...(first ? { run: runStyle(ctx, env, first) } : {}),
            children: runs(ctx, env, p),
          };
          if (!p.list) {
            instances.clear();
            out.push(new Paragraph(opts));
            return;
          }
          const level = clamp(p.list.level, 0, 4);
          if (!instances.has(level)) instances.set(level, ctx.lists.next++);
          const { indent: _unused, ...rest } = opts;
          const size = paraSize(p) * ctx.textScale;
          out.push(
            new Paragraph({
              ...rest,
              numbering: { reference: p.list.ordered ? 'numbers' : 'bullets', level, instance: p.list.ordered ? instances.get([...instances.keys()][0]!)! : 0 },
              indent: { left: indent.left + twips(size * 1.5 * (level + 1)), hanging: twips(size * 1.5) },
            }),
          );
        });
        return;
      }
      case 'inline': {
        const children: ParagraphChild[] = [];
        b.parts.forEach((part, i) => {
          if (i > 0) children.push(new TextRun({ text: '  ' }));
          if (part.kind === 'text') children.push(...runs(ctx, env, part.paras[0]!));
          else {
            const img = imageRun(ctx, part.id, part.name, part.w * ctx.textScale, part.h * ctx.textScale);
            if (img) children.push(img);
          }
        });
        const text = b.parts.find((p) => p.kind === 'text');
        const title = text?.kind === 'text' ? heading(ctx, text.paras[0]!) : {};
        out.push(new Paragraph({ ...place, ...title, spacing: { before, after: 0 }, children }));
        return;
      }
      case 'image': {
        const fit = Math.min(1, env.width / pt(b.w));
        const img = imageRun(ctx, b.key, b.name, pt(b.w) * fit, pt(b.h) * fit);
        if (!img) return;
        const room = Math.max(0, env.width - pt(b.w) * fit);
        out.push(new Paragraph({ alignment: ALIGN[b.align], indent: { left: Math.min(indent.left, twips(room)) }, spacing: { before, after: 0 }, children: [img] }));
        return;
      }
      case 'rule':
        out.push(
          new Paragraph({
            ...place,
            spacing: { before, after: 0, line: 40, lineRule: LineRuleType.EXACT },
            border: { bottom: border({ color: b.color, weight: b.weight }, env.behind, ctx.scale) },
            run: { size: 2 },
            children: [],
          }),
        );
        return;
      case 'table':
        if (out[out.length - 1] instanceof Table || before > 20) out.push(spacer(before / 20));
        out.push(table(ctx, env, b));
    }
  });
  return out;
}

// Text may be enlarged while boxes are not, and fonts differ slightly between apps, so one-line texts
// tell their column how wide it has to be.

function blockNeed(ctx: Ctx, b: Block): number {
  const own = b.align === 'left' || b.align === 'justify' ? b.indentLeft * ctx.scale : 0;
  switch (b.type) {
    case 'text': {
      const size = Math.max(...b.item.paras.map(paraSize)) * ctx.textScale;
      return own + (b.item.singleLine ? lineWidth(b.item) * ctx.textScale * 1.05 + 2 : Math.min(b.item.w * ctx.textScale, size * 6));
    }
    case 'inline':
      return own + b.parts.reduce((sum, p) => sum + (p.kind === 'text' ? lineWidth(p) : p.w) * ctx.textScale * 1.05, 0) + b.parts.length * ctx.body * ctx.textScale * 0.6;
    case 'image':
      return own + b.w * ctx.scale * 0.6;
    case 'rule':
      return 0;
    case 'table':
      return own + columnNeeds(ctx, b).reduce((x, y) => x + y, 0);
  }
}

function columnNeeds(ctx: Ctx, t: TableBlock): number[] {
  return t.cols.map((_, i) =>
    Math.max(
      ...t.rows.map((r) => {
        const c = r.cells[i]!;
        // The gap between two cards.
        if (!c.blocks.length && !c.fill) return t.cols[i]! * ctx.scale;
        return Math.max(0, ...c.blocks.map((b) => blockNeed(ctx, b))) + (c.pad.left + c.pad.right) * ctx.scale;
      }),
    ),
  );
}

/** Designed widths, with tight columns widened at the expense of roomy ones. */
function columnWidths(ctx: Ctx, t: TableBlock, room: number): number[] {
  const design = t.cols.map((c) => c * ctx.scale);
  const total = (v: number[]): number => v.reduce((a, b) => a + b, 0);
  const shrink = Math.min(1, room / total(design));
  const base = design.map((d) => d * shrink);
  const needs = columnNeeds(ctx, t);
  const wanted = base.map((d, i) => Math.max(d, needs[i]!));
  const over = total(wanted) - Math.max(room, total(base));
  if (over <= 0) return wanted;
  const spare = base.map((d, i) => Math.max(0, d - needs[i]!));
  const available = total(spare);
  if (available >= over) return wanted.map((w, i) => w - (spare[i]! / available) * over);
  // Not enough room for everyone: share what there is.
  const tight = wanted.map((w, i) => w - spare[i]!);
  return tight.map((w) => (w * room) / total(tight));
}

const NONE: IBorderOptions = { style: BorderStyle.NONE, size: 0, color: 'auto' };

function border(edge: Edge | undefined, behind: string, scale: number): IBorderOptions {
  if (!edge) return NONE;
  // Eighths of a point; Word draws nothing thinner than 1/4 pt.
  return { style: BorderStyle.SINGLE, size: clamp(Math.round(edge.weight * scale * 8), 2, 96), color: blend(edge.color, behind) };
}

function table(ctx: Ctx, env: Env, t: TableBlock): Table {
  const pt = (px: number): number => px * ctx.scale;
  const need = columnNeeds(ctx, t).reduce((a, b) => a + b, 0);
  const natural = Math.max(need, t.cols.reduce((a, b) => a + pt(b), 0));
  // Give up indentation before squeezing the columns.
  const indent = t.align === 'left' ? clamp(Math.min(pt(t.indentLeft), env.width - natural), 0, env.width * 0.8) : 0;
  const widths = columnWidths(ctx, t, env.width - indent).map((w) => Math.max(20, twips(w)));
  return new Table({
    width: { size: widths.reduce((a, b) => a + b, 0), type: WidthType.DXA },
    columnWidths: widths,
    layout: TableLayoutType.FIXED,
    alignment: ALIGN[t.align === 'justify' ? 'left' : t.align],
    ...(indent > 0 ? { indent: { size: twips(indent), type: WidthType.DXA } } : {}),
    borders: { top: NONE, bottom: NONE, left: NONE, right: NONE, insideHorizontal: NONE, insideVertical: NONE },
    rows: t.rows.map(
      (r) =>
        new TableRow({
          ...(r.minH > 0 ? { height: { value: twips(Math.min(pt(r.minH), 600)), rule: HeightRule.ATLEAST } } : {}),
          children: r.cells.map((c, i) => tableCell(ctx, env, c, widths[i]!)),
        }),
    ),
  });
}

function tableCell(ctx: Ctx, env: Env, c: Cell, width: number): TableCell {
  const fill = c.fill ? blend(c.fill, env.behind) : env.behind;
  const side = (px: number): number => Math.min(twips(px * ctx.scale), Math.round(width * 0.4));
  const pad = { top: twips(c.pad.top * ctx.scale), bottom: twips(c.pad.bottom * ctx.scale), left: side(c.pad.left), right: side(c.pad.right) };
  const inner = Math.max(6, (width - pad.left - pad.right) / 20);
  const children = render(ctx, { behind: fill, width: inner }, c.blocks);
  // Word calls a file corrupt when a cell is empty or ends in a table.
  if (children.length === 0 || children[children.length - 1] instanceof Table) children.push(spacer(1));
  const edge = (e: Edge | undefined): IBorderOptions => border(e, env.behind, ctx.scale);
  return new TableCell({
    width: { size: width, type: WidthType.DXA },
    margins: { ...pad, marginUnitType: WidthType.DXA },
    ...(c.fill ? { shading: { type: ShadingType.CLEAR, color: 'auto', fill } } : {}),
    borders: { top: edge(c.border.top), right: edge(c.border.right), bottom: edge(c.border.bottom), left: edge(c.border.left) },
    verticalAlign: { top: VerticalAlign.TOP, center: VerticalAlign.CENTER, bottom: VerticalAlign.BOTTOM }[c.valign],
    children,
  });
}

// ---- Pages ------------------------------------------------------------------

function pageSize(doc: FrameDoc, page: DocOptions['page']): [number, number] {
  if (page === 'frame') {
    const s = Math.min(0.75, MAX_PAGE_PT / Math.max(doc.w, doc.h));
    return [doc.w * s, doc.h * s];
  }
  const [w, h] = PAGES[page];
  return doc.w > doc.h * 1.15 ? [h, w] : [w, h];
}

function section(doc: FrameDoc, pageColor: string, base: Pick<Ctx, 'pictures' | 'options' | 'lists'>, first: boolean): ISectionOptions {
  const { options } = base;
  const [pw, ph] = pageSize(doc, options.page);
  const content: Rect = doc.items.length ? boundsOf(doc.items) : { x: 0, y: 0, w: doc.w, h: doc.h };
  const toPage = pw / doc.w;
  const side = clamp(Math.min(content.x, doc.w - content.x - content.w), 0, doc.w * 0.2);
  const margin = clamp(side * toPage, 24, 90);
  const region: Rect = { x: side, y: content.y, w: doc.w - side * 2, h: content.h };
  const width = pw - margin * 2;
  // Phone-sized frames aren't blown up to fill a sheet.
  const scale = Math.min(width / region.w, 1);
  const body = bodySize(doc.items);
  const textScale = options.readable ? Math.max(scale, Math.min(MIN_BODY_PT / body, scale * 2.5)) : scale;
  const ctx: Ctx = { ...base, scale, textScale, body, headings: headingSizes(doc.items, body) };
  const own = doc.background ? blend(doc.background, 'FFFFFF') : 'FFFFFF';

  let blocks = layout(doc.items, region);
  if (own !== pageColor) {
    // Word has one page colour per file, so a frame with another colour sits in a shaded cell.
    const pad = Math.max(0, 12 / scale);
    const cell: Cell = { blocks, fill: { hex: own, alpha: 1 }, border: {}, pad: { top: pad, right: pad, bottom: pad, left: pad }, valign: 'top' };
    blocks = [{ type: 'table', cols: [region.w], rows: [{ cells: [cell], minH: 0 }], painted: true, before: 0, align: 'left', indentLeft: 0, indentRight: 0 }];
  }
  const children = render(ctx, { behind: pageColor, width }, blocks);
  if (children.length === 0 || children[children.length - 1] instanceof Table) children.push(spacer(1));
  const landscape = pw > ph;
  return {
    properties: {
      type: first || options.pageBreaks ? SectionType.NEXT_PAGE : SectionType.CONTINUOUS,
      page: {
        // docx swaps the two itself for landscape pages.
        size: { width: twips(Math.min(pw, ph)), height: twips(Math.max(pw, ph)), orientation: landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT },
        margin: {
          top: twips(clamp(content.y * toPage, 24, 90)),
          bottom: twips(clamp((doc.h - content.y - content.h) * toPage, 24, 54)),
          left: twips(margin),
          right: twips(margin),
          header: 0,
          footer: 0,
        },
      },
    },
    children,
  };
}

function mostCommonBackground(docs: FrameDoc[]): string {
  const votes = new Map<string, number>();
  for (const d of docs) {
    const c = d.background ? blend(d.background, 'FFFFFF') : 'FFFFFF';
    votes.set(c, (votes.get(c) ?? 0) + 1);
  }
  return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'FFFFFF';
}

/** Font families the reader needs installed, most used first. */
export function fontsUsed(docs: FrameDoc[]): string[] {
  const chars = new Map<string, number>();
  for (const d of docs) eachPara(d.items, (p) => p.runs.forEach((r) => r.text && chars.set(r.font, (chars.get(r.font) ?? 0) + r.text.length)));
  return [...chars].sort((a, b) => b[1] - a[1]).map(([f]) => f);
}

export function buildDocument(docs: FrameDoc[], pictures: Record<string, ReadyPicture>, options: DocOptions): Document {
  const pageColor = mostCommonBackground(docs);
  const base = { pictures, options, lists: { next: 1 } };
  const levels = (format: (level: number) => { format: (typeof LevelFormat)[keyof typeof LevelFormat]; text: string }) =>
    [0, 1, 2, 3, 4].map((level) => ({ level, ...format(level), alignment: AlignmentType.LEFT }));
  const plain = { run: {}, paragraph: { spacing: { before: 0, after: 0 } } };
  return new Document({
    title: options.title,
    creator: 'DocSync',
    ...(pageColor === 'FFFFFF' ? {} : { background: { color: pageColor } }),
    styles: {
      default: {
        document: { run: { font: fontsUsed(docs)[0] ?? 'Arial', size: 22 } },
        heading1: plain,
        heading2: plain,
        heading3: plain,
        heading4: plain,
      },
    },
    numbering: {
      config: [
        { reference: 'bullets', levels: levels((l) => ({ format: LevelFormat.BULLET, text: ['•', '◦', '▪', '•', '◦'][l]! })) },
        { reference: 'numbers', levels: levels((l) => ({ format: [LevelFormat.DECIMAL, LevelFormat.LOWER_LETTER, LevelFormat.LOWER_ROMAN, LevelFormat.DECIMAL, LevelFormat.LOWER_LETTER][l]!, text: `%${l + 1}.` })) },
      ],
    },
    sections: docs.map((d, i) => section(d, pageColor, base, i === 0)),
  });
}

export const toBlob = (doc: Document): Promise<Blob> => Packer.toBlob(doc);
export const toBytes = (doc: Document): Promise<Uint8Array> => Packer.toBuffer(doc);
