// PostScript font names. Photoshop finds fonts by that name alone, so read it from a PDF Figma
// exported with the font embedded, and only build it from family + style when that fails.

import type { FontSample } from "./model";

export interface ResolvedFont {
  key: string;
  family: string;
  style: string;
  ps: string;
  exact: boolean;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
// Comparable form of a PostScript name or family+style: drops "Regular" and vendor suffixes like
// Arial-BoldMT / TimesNewRomanPSMT.
export const comparable = (s: string) => norm(s).replace(/regular/g, "").replace(/(psmt|mt|ps)$/, "");

/** Real PostScript names of the fonts embedded in a Figma-exported PDF. */
export function pdfFontNames(bytes: Uint8Array | null): string[] {
  if (!bytes) return [];
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const names = new Set<string>();
  for (const m of s.matchAll(/\/(?:BaseFont|FontName)\s*\/([^\s/[\]<>(){}%]+)/g)) {
    const name = m[1]!
      .replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
      .replace(/^[A-Z]{6}\+/, "") // subset tag, e.g. ABCDEF+Inter-Bold
      .replace(/-Identity-[HV]$/, "");
    if (name) names.add(name);
  }
  return [...names];
}

export const guessPs = (family: string, style: string) => `${family.replace(/\s+/g, "")}-${style.replace(/\s+/g, "")}`;

/** Lato-Italic, Helvetica-Oblique, SourceSansPro-BoldIt, MinionPro-It. */
export function isItalicName(name: string): boolean {
  const style = name.split("-").slice(1).join("-");
  return /italic|oblique|slant/i.test(name) || /(^|[a-z])It$/.test(style) || /^It([A-Z]|$)/.test(style);
}

export function resolveFonts(samples: FontSample[]): ResolvedFont[] {
  return samples.map((f) => {
    // Never let an upright font pick an italic name (or the reverse).
    const names = pdfFontNames(f.pdf).filter((n) => isItalicName(n) === f.italic);
    const target = comparable(f.family + f.style);
    let ps = names.find((n) => comparable(n) === target);
    if (!ps && names.length === 1 && comparable(names[0]!).startsWith(norm(f.family).slice(0, 3))) ps = names[0];
    return { key: f.key, family: f.family, style: f.style, ps: ps ?? guessPs(f.family, f.style), exact: !!ps };
  });
}
