// Plain-JSON model shared by the main thread and the UI. All coordinates are frame-relative px.

export interface Color {
  hex: string;
  /** 0..1 */
  alpha: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ItemBase extends Rect {
  id: string;
  name: string;
}

export interface Run {
  /** May contain \n for soft line breaks. */
  text: string;
  font: string;
  sizePx: number;
  bold: boolean;
  italic: boolean;
  color: Color;
  underline: boolean;
  strike: boolean;
  caps: 'none' | 'all' | 'small';
  letterSpacingPx: number;
  url?: string;
}

export interface Para {
  runs: Run[];
  list?: { ordered: boolean; level: number };
  /** Line height as a multiple of the font size; undefined = automatic. */
  lineHeight?: number;
}

export type Align = 'left' | 'center' | 'right' | 'justify';

export interface TextItem extends ItemBase {
  kind: 'text';
  paras: Para[];
  align: Align;
  singleLine: boolean;
  paragraphSpacingPx: number;
}

/** Any layer that is not text: exported as a PNG unless it turns out to be a background. */
export interface ImageItem extends ItemBase {
  kind: 'image';
  /** Solid (or averaged gradient) colour, when the layer is a plain shape. */
  fill?: Color;
  stroke?: Stroke;
  /** Photo or illustration: must never be dropped or reduced to a colour. */
  picture: boolean;
  /** Blurred glow: only ever decoration. */
  blurred: boolean;
}

export interface Stroke {
  color: Color;
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface BoxItem extends ItemBase {
  kind: 'box';
  fill?: Color;
  stroke?: Stroke;
  /** Image key of a picture that sits behind the children. */
  backdrop?: string;
  children: Item[];
}

export interface LineItem extends ItemBase {
  kind: 'line';
  dir: 'h' | 'v';
  color: Color;
  weight: number;
}

export type Item = TextItem | ImageItem | BoxItem | LineItem;

export interface FrameDoc {
  name: string;
  w: number;
  h: number;
  background?: Color;
  items: Item[];
}

export interface PictureData {
  bytes: Uint8Array;
  /** Set for raw image fills: the UI crops them to this box (w / h) before use. */
  cropAspect?: number;
}

export type Pictures = Record<string, PictureData>;

export interface FrameInfo {
  id: string;
  name: string;
  width: number;
  height: number;
}

export type MainToUi =
  | { type: 'selection'; frames: FrameInfo[] }
  | { type: 'thumb'; id: string; bytes: Uint8Array }
  | { type: 'frame'; index: number; total: number; doc: FrameDoc; pictures: Pictures; notes: string[] }
  | { type: 'error'; message: string };

export type UiToMain = { type: 'ready' } | { type: 'export'; ids: string[] };
