// Free-form layers -> flowing document blocks, by recursively cutting the frame into rows and columns.
// Units stay in Figma px; docx.ts does the scaling. No Figma globals.
import type { Align, BoxItem, Color, ImageItem, Item, LineItem, Rect, Stroke, TextItem } from './model';

interface Placed {
  /** Empty space above this block. */
  before: number;
  align: Align;
  indentLeft: number;
  indentRight: number;
}

export interface TextBlock extends Placed {
  type: 'text';
  item: TextItem;
}
/** Small icons and one-line texts sitting next to each other: one paragraph. */
export interface InlineBlock extends Placed {
  type: 'inline';
  parts: Array<TextItem | ImageItem>;
}
export interface ImageBlock extends Placed {
  type: 'image';
  key: string;
  name: string;
  w: number;
  h: number;
}
export interface RuleBlock extends Placed {
  type: 'rule';
  color: Color;
  weight: number;
}
export interface Edge {
  color: Color;
  weight: number;
}
export interface Cell {
  blocks: Block[];
  fill?: Color;
  border: { top?: Edge; right?: Edge; bottom?: Edge; left?: Edge };
  pad: { top: number; right: number; bottom: number; left: number };
  valign: 'top' | 'center' | 'bottom';
}
export interface TableBlock extends Placed {
  type: 'table';
  cols: number[];
  rows: Array<{ cells: Cell[]; minH: number }>;
  /** Cells carry fills or borders, so gaps between rows are visible. */
  painted: boolean;
}
export type Block = TextBlock | InlineBlock | ImageBlock | RuleBlock | TableBlock;

const right = (r: Rect): number => r.x + r.w;
const bottom = (r: Rect): number => r.y + r.h;

export function boundsOf(items: ReadonlyArray<Rect>): Rect {
  const x = Math.min(...items.map((i) => i.x));
  const y = Math.min(...items.map((i) => i.y));
  return { x, y, w: Math.max(...items.map(right)) - x, h: Math.max(...items.map(bottom)) - y };
}

/** Text boxes are often wider than their text; estimate what one line really takes, in px. */
export function lineWidth(item: TextItem): number {
  const estimate = item.paras[0]!.runs.reduce((sum, r) => sum + r.text.length * (r.sizePx * (r.caps === 'all' ? 0.78 : 0.62) + r.letterSpacingPx), 0);
  return Math.min(item.w, estimate);
}

const isPainted = (i: Item): boolean => i.kind === 'box' && Boolean(i.fill || i.stroke);
const isGroup = (i: Item): i is BoxItem => i.kind === 'box' && !i.fill && !i.stroke && !i.backdrop;

/** Split items into bands separated by empty space along one axis; slight overlaps are tolerated. */
function cut(items: Item[], axis: 'x' | 'y'): Item[][] {
  const start = (i: Item): number => i[axis];
  const size = (i: Item): number => (axis === 'x' ? i.w : i.h);
  const bands: Item[][] = [];
  let end = -Infinity;
  let last = Infinity;
  for (const item of [...items].sort((a, b) => start(a) - start(b))) {
    const tolerance = Math.min(6, 0.2 * Math.min(size(item), last));
    const band = bands[bands.length - 1];
    if (!band || start(item) >= end - tolerance) {
      bands.push([item]);
      last = size(item);
    } else {
      band.push(item);
      last = Math.max(last, size(item));
    }
    end = Math.max(end, start(item) + size(item));
  }
  return bands;
}

// ---- Vertical stacks --------------------------------------------------------

export function layout(items: Item[], region: Rect): Block[] {
  return stack(items, region);
}

function stack(items: Item[], region: Rect): Block[] {
  if (items.length === 0) return [];
  const blocks: Block[] = [];
  let y = region.y;
  for (const band of cut(items, 'y')) {
    const box = boundsOf(band);
    const made = band.length === 1 ? single(band[0]!, region) : splitBand(band, region);
    if (made[0]) made[0].before += Math.max(0, box.y - y);
    blocks.push(...made);
    y = Math.max(y, bottom(box));
  }
  return mergeTables(blocks);
}

/** Several items share one horizontal band: side by side, or tangled. */
function splitBand(items: Item[], region: Rect): Block[] {
  const cols = cut(items, 'x');
  if (cols.length > 1) return row(cols, region);
  // Tangled: open up transparent groups and try again.
  if (items.some(isGroup)) {
    const open = items.flatMap((i) => (isGroup(i) ? i.children : [i]));
    return open.length ? stack(open, { ...region, y: boundsOf(open).y }) : [];
  }
  // Long vertical rules can hold rows together that would otherwise separate.
  const withoutRules = items.filter((i) => !(i.kind === 'line' && i.dir === 'v'));
  if (withoutRules.length && withoutRules.length < items.length) {
    return stack(withoutRules, { ...region, y: boundsOf(withoutRules).y });
  }
  const withoutLines = items.filter((i) => i.kind !== 'line');
  if (withoutLines.length && withoutLines.length < items.length) return stack(withoutLines, { ...region, y: boundsOf(withoutLines).y });
  // Genuinely overlapping layers: keep everything, in reading order.
  return [...items].sort((a, b) => a.y - b.y || a.x - b.x).flatMap((i) => single(i, region));
}

/** Where an item sits inside its region decides its alignment, whatever its own text alignment says. */
function place(item: Rect, region: Rect, own: Align = 'left', multiline = false): Placed {
  const l = Math.max(0, item.x - region.x);
  const r = Math.max(0, right(region) - right(item));
  const slack = Math.max(4, region.w * 0.02);
  const base = { before: 0, indentLeft: 0, indentRight: 0 };
  if (l <= slack && r <= slack) return { ...base, align: own };
  if (Math.abs(l - r) <= slack && l > slack && (!multiline || own === 'center')) {
    // Keep a centred multi-line text as narrow as it was designed.
    const indent = multiline ? l * 0.9 : 0;
    return { ...base, align: 'center', indentLeft: indent, indentRight: indent };
  }
  if (r <= slack && l > slack && (!multiline || own === 'right')) return { ...base, align: 'right', indentLeft: multiline ? l * 0.9 : 0 };
  if (own === 'center' || own === 'right') return { ...base, align: own, indentLeft: l, indentRight: r };
  return { ...base, align: own, indentLeft: l > 2 ? l : 0, indentRight: multiline && r > region.w * 0.12 ? r * 0.9 : 0 };
}

function single(item: Item, region: Rect): Block[] {
  switch (item.kind) {
    case 'text':
      return [{ type: 'text', item, ...place(item, region, item.align, !item.singleLine) }];
    case 'image':
      return [{ type: 'image', key: item.id, name: item.name, w: item.w, h: item.h, ...place(item, region) }];
    case 'line':
      return item.dir === 'v' ? [] : [{ type: 'rule', color: item.color, weight: item.weight, ...place(item, region), align: 'left', indentRight: Math.max(0, right(region) - right(item)) }];
    case 'box':
      if (isGroup(item)) return item.children.length ? stack(item.children, { ...region, y: item.y }) : [];
      return boxBlocks(item, region);
  }
}

/** A picture can't sit behind text in a flowing document, so it goes above the text instead. */
function backdropBlock(box: BoxItem, region: Rect): Block[] {
  return box.backdrop ? [{ type: 'image', key: box.backdrop, name: box.name, w: box.w, h: box.h, ...place(box, region) }] : [];
}

function boxBlocks(box: BoxItem, region: Rect): Block[] {
  if (!isPainted(box)) {
    const inner = stack(box.children, { ...region, y: boundsOf(box.children).y });
    if (inner[0]) inner[0].before += 12;
    return [...backdropBlock(box, region), ...inner];
  }
  const where = place(box, region);
  const cell = cellFromBox(box);
  const only = cell.blocks.length === 1 ? cell.blocks[0] : undefined;
  if (only?.type === 'table' && only.align === 'left') return [{ ...absorb(only, cell, box.w), ...where }];
  return [{ type: 'table', cols: [box.w], rows: [{ cells: [cell], minH: box.h }], painted: true, ...where }];
}

/** A painted box holding nothing but a table becomes that table's own background, not a nested table. */
function absorb(table: TableBlock, outer: Cell, width: number): TableBlock {
  const lastRow = table.rows.length - 1;
  const cols = [...table.cols];
  const padL = outer.pad.left + table.indentLeft;
  cols[0]! += padL;
  cols[cols.length - 1]! += Math.max(0, width - cols.reduce((a, b) => a + b, 0));
  const rows = table.rows.map((r, ri) => ({
    minH: r.minH,
    cells: r.cells.map((c, ci) => {
      const cell: Cell = { ...c, pad: { ...c.pad }, border: { ...c.border } };
      const top = outer.pad.top + table.before;
      cell.fill = c.fill ?? outer.fill;
      if (ci === 0) {
        cell.pad.left += padL;
        cell.border.left ??= outer.border.left;
      }
      if (ci === r.cells.length - 1) cell.border.right ??= outer.border.right;
      if (ri === 0) {
        cell.pad.top += top;
        cell.border.top ??= outer.border.top;
      }
      if (ri === lastRow) {
        cell.pad.bottom += outer.pad.bottom;
        cell.border.bottom ??= outer.border.bottom;
      }
      return cell;
    }),
  }));
  return { ...table, before: 0, indentLeft: 0, cols, rows, painted: true };
}

function borders(stroke: Stroke | undefined): Cell['border'] {
  if (!stroke) return {};
  const edge = (weight: number): Edge | undefined => (weight > 0 ? { color: stroke.color, weight } : undefined);
  return { top: edge(stroke.top), right: edge(stroke.right), bottom: edge(stroke.bottom), left: edge(stroke.left) };
}

function cellFromBox(box: BoxItem): Cell {
  const cell: Cell = { blocks: [], border: borders(box.stroke), pad: { top: 0, right: 0, bottom: 0, left: 0 }, valign: 'top' };
  if (box.fill) cell.fill = box.fill;
  const kids = box.children;
  if (kids.length === 0) return cell;
  const inner = boundsOf(kids);
  const gap = { l: Math.max(0, inner.x - box.x), r: Math.max(0, right(box) - right(inner)), t: Math.max(0, inner.y - box.y), b: Math.max(0, bottom(box) - bottom(inner)) };
  const side = Math.min(gap.l, gap.r, 48);
  cell.pad = { top: Math.min(gap.t, 96), bottom: Math.min(gap.b, 96), left: side, right: side };
  if (Math.abs(gap.t - gap.b) <= 4) cell.valign = 'center';
  cell.blocks = [...backdropBlock(box, box), ...stack(kids, { x: box.x + side, y: inner.y, w: box.w - side * 2, h: inner.h })];
  // Buttons and tags: a label with equal space on both sides stays centred when its box is widened.
  const label = cell.blocks.length === 1 ? cell.blocks[0]! : undefined;
  if (label?.type === 'text' && label.item.singleLine && side > 2 && Math.abs(gap.l - gap.r) <= 2 && lineWidth(label.item) > label.item.w * 0.85) label.align = 'center';
  return cell;
}

// ---- Side by side -----------------------------------------------------------

function inlineRow(cols: Item[][], region: Rect): Block[] | null {
  const parts = cols.map((c) => unwrap(c));
  if (!parts.every((p): p is TextItem | ImageItem => p !== null && (p.kind === 'image' || (p.kind === 'text' && p.singleLine && p.paras.length === 1)))) return null;
  const texts = parts.filter((p): p is TextItem => p.kind === 'text');
  if (texts.length === 0) return null;
  const size = Math.max(...texts.flatMap((t) => t.paras.flatMap((p) => p.runs.map((r) => r.sizePx))));
  if (parts.some((p) => p.kind === 'image' && p.h > size * 2.2)) return null;
  for (let i = 1; i < parts.length; i++) if (parts[i]!.x - right(parts[i - 1]!) > size * 1.25) return null;
  return [{ type: 'inline', parts, ...place(boundsOf(parts), region) }];
}

/** See through groups that only wrap one thing. */
function unwrap(items: Item[]): Item | null {
  const only = items.length === 1 ? items[0]! : null;
  return only && isGroup(only) ? unwrap(only.children) : only;
}

/** Tables drawn column by column: regroup them row by row when the cells line up. */
function transpose(cols: Item[][], region: Rect): Block[] | null {
  const stacks = cols.map((c) => (c.length === 1 && isGroup(c[0]!) ? [...c[0]!.children].sort((a, b) => a.y - b.y) : []));
  const n = stacks[0]!.length;
  if (n < 2 || stacks.some((s) => s.length !== n || s.some((i) => i.kind !== 'box'))) return null;
  for (let r = 0; r < n; r++) {
    const first = stacks[0]![r]!;
    if (stacks.some((s) => Math.abs(s[r]!.y - first.y) > 3 || Math.abs(s[r]!.h - first.h) > 3)) return null;
  }
  const rows = Array.from({ length: n }, (_, r) => stacks.map((s) => s[r]!));
  return stack(rows.flat(), { ...region, y: boundsOf(rows[0]!).y });
}

function row(all: Item[][], region: Rect): Block[] {
  // Vertical rules between columns become cell borders.
  const ruleAfter = new Map<number, LineItem>();
  const cols: Item[][] = [];
  for (const c of all) {
    const only = c[0]!;
    if (c.length === 1 && only.kind === 'line' && only.dir === 'v') {
      if (cols.length) ruleAfter.set(cols.length - 1, only);
    } else cols.push(c);
  }
  if (cols.length === 0) return [];
  if (cols.length === 1) return stack(cols[0]!, { ...region, y: boundsOf(cols[0]!).y });
  if (ruleAfter.size === 0) {
    const special = inlineRow(cols, region) ?? transpose(cols, region);
    if (special) return special;
  }

  const boxes = cols.map((c) => boundsOf(c));
  const whole = boundsOf(boxes);
  const widths: number[] = [];
  const cells: Cell[] = [];
  let cursor = whole.x;
  let painted = false;
  cols.forEach((col, i) => {
    const b = boxes[i]!;
    const only = col.length === 1 && col[0]!.kind === 'box' ? (col[0] as BoxItem) : null;
    const isPaintedCell = only !== null && isPainted(only);
    const gap = Math.max(0, b.x - cursor);
    let lead = gap;
    if (isPaintedCell && gap > 3) {
      widths.push(gap);
      cells.push({ blocks: [], border: {}, pad: { top: 0, right: 0, bottom: 0, left: 0 }, valign: 'top' });
      lead = 0;
    }
    const next = boxes[i + 1];
    const nextPainted = cols[i + 1]?.length === 1 && isPainted(cols[i + 1]![0]!);
    // A plain column owns the space up to the next one, so its text has room if fonts differ.
    let end = right(b);
    if (!isPaintedCell && next && !nextPainted) end = Math.max(end, next.x);
    else if (!isPaintedCell && !next) end = Math.max(end, right(region));
    const cell: Cell =
      only && (isPaintedCell || isGroup(only))
        ? cellFromBox(only)
        : { blocks: stack(col, b), border: {}, pad: { top: 0, right: 0, bottom: 0, left: 0 }, valign: 'top' };
    if (!isPaintedCell) {
      cell.pad.left += lead;
      if (next && !nextPainted) cell.pad.right += Math.min(24, end - right(b));
      const above = b.y - whole.y;
      const below = bottom(whole) - bottom(b);
      if (above + below > 4) {
        cell.valign = Math.abs(above - below) <= Math.max(4, whole.h * 0.06) ? 'center' : above > below ? 'bottom' : 'top';
        if (cell.valign === 'top') cell.pad.top += above;
      }
    } else painted = true;
    const rule = ruleAfter.get(i);
    if (rule) cell.border.right = { color: rule.color, weight: rule.weight };
    const start = isPaintedCell ? b.x : cursor;
    widths.push(Math.max(1, end - start));
    cells.push(cell);
    cursor = end;
  });
  return [{ type: 'table', cols: widths, rows: [{ cells, minH: painted ? whole.h : 0 }], painted, before: 0, align: 'left', indentLeft: Math.max(0, whole.x - region.x), indentRight: 0 }];
}

// ---- Real tables ------------------------------------------------------------

function sameColumns(a: TableBlock, b: TableBlock): boolean {
  if (a.cols.length !== b.cols.length || a.cols.length < 2) return false;
  const total = a.cols.reduce((s, c) => s + c, 0);
  const tolerance = Math.max(6, total * 0.02);
  let ea = a.indentLeft;
  let eb = b.indentLeft;
  if (Math.abs(ea - eb) > tolerance) return false;
  for (let i = 0; i < a.cols.length; i++) {
    ea += a.cols[i]!;
    eb += b.cols[i]!;
    if (Math.abs(ea - eb) > tolerance) return false;
  }
  return true;
}

/** Consecutive rows with matching columns are one table, also when thin rules separate them. */
function mergeTables(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const prev = out[out.length - 1];
    if (prev?.type === 'table') {
      const rule = block.type === 'rule' ? block : undefined;
      const next = rule ? blocks[i + 1] : block;
      if (next?.type === 'table' && sameColumns(prev, next)) {
        const gap = next.before + (rule?.before ?? 0);
        const painted = prev.painted || next.painted;
        if (gap <= (painted ? 3 : 48)) {
          const last = prev.rows[prev.rows.length - 1]!;
          if (rule) {
            const edge: Edge = { color: rule.color, weight: rule.weight };
            for (const c of last.cells) {
              c.border.bottom = edge;
              c.pad.bottom += rule.before;
            }
          }
          for (const c of next.rows[0]!.cells) c.pad.top += next.before;
          prev.rows.push(...next.rows);
          prev.painted = painted;
          if (rule) i++;
          continue;
        }
      }
    }
    out.push(block);
  }
  return out;
}
