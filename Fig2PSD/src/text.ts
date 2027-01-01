// A Figma text layer as Photoshop type: where its lines really sit, and the ag-psd text data.

import type { LayerTextData, ParagraphStyle, TextStyle } from "ag-psd";
import type { Mat, TextModel, TextRun } from "./model";
import { IDENTITY, apply, mul } from "./paths";
import { BOX_FIRST_BASELINE, BOX_HEIGHT_PAD, BOX_WIDTH_PAD } from "./photoshop";

// ---- Baselines, read from Figma's SVG -------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (s: string) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e: string) =>
  e[0] !== "#" ? ENTITIES[e] ?? all : String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));

function parseTransform(s: string | undefined): Mat {
  let m = IDENTITY;
  for (const t of (s ?? "").matchAll(/(matrix|translate|rotate|scale)\s*\(([^)]*)\)/g)) {
    const v = t[2]!.split(/[\s,]+/).filter(Boolean).map(Number);
    if (t[1] === "matrix") m = mul(m, v as Mat);
    else if (t[1] === "translate") m = mul(m, [1, 0, 0, 1, v[0]!, v[1] ?? 0]);
    else if (t[1] === "scale") m = mul(m, [v[0]!, 0, 0, v[1] ?? v[0]!, 0, 0]);
    else {
      const r = (v[0]! * Math.PI) / 180, c = Math.cos(r), n = Math.sin(r), [, x = 0, y = 0] = v;
      m = mul(mul(mul(m, [1, 0, 0, 1, x, y]), [c, n, -n, c, 0, 0]), [1, 0, 0, 1, -x, -y]);
    }
  }
  return m;
}

export interface Line {
  y: number; // baseline, from the top of the text box
  length: number; // characters on it
  text: string;
}

/** How far letters typically reach above and below their baseline, in font sizes. */
export const LINE_ASCENT = 0.93;
export const LINE_DESCENT = 0.23;

/** The lines of a text layer, top to bottom. Figma writes each line (and style run) as a positioned <tspan>. */
export function textLines(svg: string, toLocal: Mat): Line[] {
  const lines: Line[] = [];
  const stack: Mat[] = [IDENTITY];
  const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`))?.[1];
  const re = /<(\/?)([\w:]+)([^>]*?)(\/?)>([^<]*)/g;
  for (const [, close, name, attrs, empty, content] of svg.matchAll(re)) {
    if (close) {
      stack.pop();
      continue;
    }
    const m = mul(stack[stack.length - 1] ?? IDENTITY, parseTransform(attr(` ${attrs}`, "transform")));
    if (!empty) stack.push(m);
    if (name !== "tspan") continue;
    const x = parseFloat(attr(` ${attrs}`, "x") ?? ""), y = parseFloat(attr(` ${attrs}`, "y") ?? "");
    if (isNaN(x) || isNaN(y)) continue;
    const at = apply(mul(toLocal, m), x, y).y;
    const text = unescapeXml(content ?? "").replace(/\n/g, ""), length = text.length;
    const same = lines.find((l) => Math.abs(l.y - at) < 0.5);
    if (same) {
      same.length += length;
      same.text += text;
    } else lines.push({ y: at, length, text });
  }
  return lines.sort((a, b) => a.y - b.y);
}

export interface TextLayout {
  baseline: number; // first baseline, from the top of Figma's text box
  lastBaseline: number;
  /** One per run; null leaves Photoshop's own auto leading on. */
  leading: (number | null)[];
  firstLineSize: number; // largest font size on the first line
  lineHeight: number; // a typical line, for padding
}

function largestSize(runs: TextRun[], chars: number): number {
  let size = 0, left = chars;
  for (const r of runs) {
    if (!r.text) continue;
    const newline = r.text.indexOf("\n");
    size = Math.max(size, r.size);
    left -= newline < 0 ? r.text.length : newline;
    if (newline >= 0 || left <= 0) break;
  }
  return size || 12;
}

export function layoutText(t: TextModel): TextLayout {
  const text = t.runs.map((r) => r.text).join("");
  const runs = t.runs.filter((r) => r.text);
  const firstRun = runs[0] ?? t.runs[0];
  const biggest = runs.reduce((s, r) => Math.max(s, r.size), 0) || firstRun?.size || 12;

  let lines = t.svg && t.svgMatrix ? textLines(t.svg, t.svgMatrix) : [];
  // Ignore a measurement that is clearly not inside this text box.
  if (lines.length && (!(lines[0]!.y > -biggest) || !(lines[0]!.y < t.h + biggest))) lines = [];

  // Auto line height: Figma's own line distance, when there are lines to measure and one size.
  let auto: number | null = null;
  if (lines.length > 1 && runs.every((r) => r.lineHeight === null && r.size === firstRun!.size)) {
    auto = Math.min(...lines.slice(1).map((l, i) => l.y - lines[i]!.y));
    if (lines.length === text.split("\n").length) auto -= t.paragraphSpacing; // every line is a paragraph
    if (!(auto > 0)) auto = null;
  }
  const leading = t.runs.map((r) => r.lineHeight ?? auto);
  const firstLineSize = largestSize(t.runs, lines[0]?.length || Infinity);
  const lineHeight = Math.max(...t.runs.map((r, i) => leading[i] ?? r.size * 1.2), 0) || biggest * 1.2;

  if (lines.length) return { baseline: lines[0]!.y, lastBaseline: lines[lines.length - 1]!.y, leading, firstLineSize, lineHeight };

  // No measurement (hidden text can't be exported): place the line from typical font metrics.
  const ascent = LINE_ASCENT * firstLineSize, descent = LINE_DESCENT * firstLineSize;
  const first = (lineHeight - ascent - descent) / 2 + ascent;
  const rest = (text.split("\n").length - 1) * (lineHeight + t.paragraphSpacing);
  const spare = Math.max(t.h - lineHeight - rest, 0);
  const baseline = first + (t.verticalAlign === "CENTER" ? spare / 2 : t.verticalAlign === "BOTTOM" ? spare : 0);
  return { baseline, lastBaseline: baseline + rest, leading, firstLineSize, lineHeight };
}

// ---- Photoshop text data --------------------------------------------------------------------

const ALIGN = { LEFT: "left", CENTER: "center", RIGHT: "right", JUSTIFIED: "justify-left" } as const;
const CAPS = { normal: 0, small: 1, all: 2 };

export function toTextData(t: TextModel, scale: number, psName: (r: TextRun) => string): LayerTextData {
  const layout = layoutText(t);
  // Figma's soft line break (U+2028) is Photoshop's Shift+Enter character. Both are one character long.
  const soft = (s: string) => s.replace(/\u2028/g, "\u0003");
  const style = (r: TextRun, i: number): TextStyle => ({
    font: { name: psName(r) },
    fontSize: r.size,
    fillColor: { r: r.color.r * 255, g: r.color.g * 255, b: r.color.b * 255 },
    tracking: Math.round(r.tracking),
    autoLeading: layout.leading[i] === null,
    ...(layout.leading[i] === null ? {} : { leading: layout.leading[i]! }),
    underline: r.underline,
    strikethrough: r.strike,
    fontCaps: CAPS[r.caps],
  });
  const paragraphStyle: ParagraphStyle = {
    justification: t.align === "JUSTIFIED" && !t.box ? "left" : ALIGN[t.align],
    spaceAfter: t.paragraphSpacing,
    firstLineIndent: t.paragraphIndent,
    autoHyphenate: false,
  };
  const text: LayerTextData = {
    text: soft(t.runs.map((r) => r.text).join("")),
    orientation: "horizontal",
    antiAlias: "smooth",
    style: t.runs[0] ? style(t.runs[0], 0) : {},
    styleRuns: t.runs.map((r, i) => ({ length: r.text.length, style: style(r, i) })),
    paragraphStyle,
  };
  const place = (x: number, y: number) => mul(t.matrix, [1, 0, 0, 1, x, y]) as number[];

  if (!t.box) {
    const x = t.align === "CENTER" ? t.w / 2 : t.align === "RIGHT" ? t.w : 0;
    return { ...text, shapeType: "point", pointBase: [0, 0], transform: place(x, layout.baseline), left: 0, top: 0, right: 0, bottom: 0 };
  }
  const pad = BOX_WIDTH_PAD * scale;
  const top = layout.baseline - BOX_FIRST_BASELINE * layout.firstLineSize;
  const w = t.w + 2 * pad;
  const h = Math.max(t.h, layout.lastBaseline) - top + BOX_HEIGHT_PAD * layout.lineHeight;
  return { ...text, shapeType: "box", boxBounds: [0, 0, w, h], transform: place(-pad, top), left: 0, top: 0, right: w, bottom: h };
}
