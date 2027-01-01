// The plain document model the main thread sends to the UI, plus the messages between them.
// Every position is in document pixels (already multiplied by the export scale) unless noted.
// Lists of layers run bottom to top, the same as Figma's children and ag-psd's.

/** [a, b, c, d, e, f]: x' = a*x + c*y + e, y' = b*x + d*y + f. */
export type Mat = [number, number, number, number, number, number];

/** 0-1 per channel. */
export type RGB01 = { r: number; g: number; b: number };
export type Point = { x: number; y: number };

export interface PathData {
  data: string; // Figma path: absolute M L Q C Z
  rule: "NONZERO" | "EVENODD";
}

/** Path data in a layer's own space, and the matrix that takes it to document pixels. */
export interface Outline {
  paths: PathData[];
  matrix: Mat;
}

export interface GradientStop {
  position: number;
  color: RGB01;
  alpha: number;
}

export type ShapeFill =
  // `alpha` fades only the fill, for a shape whose stroke has an opacity of its own.
  | { type: "solid"; color: RGB01; alpha?: number }
  // `from` and `to` are where the gradient is 0 and 1; colours run square to that line.
  | { type: "linear"; from: Point; to: Point; stops: GradientStop[] }
  // A round one. Photoshop has no oval gradients, so those are painted.
  | { type: "radial"; centre: Point; radius: number; stops: GradientStop[] };

/** Another fill on top of a shape's own, as a Gradient Overlay layer style. */
export interface OverlayModel {
  fill: ShapeFill;
  opacity: number;
}

export type PixelFill =
  | Extract<ShapeFill, { type: "linear" }>
  // `matrix` takes Figma's unit gradient space (centre 0.5,0.5, radius 0.5) to document pixels.
  | { type: "radial" | "angular"; matrix: Mat; stops: GradientStop[] }
  // `w`/`h` are the layer's own size, `matrix` takes that space to document pixels.
  | {
      type: "image"; hash: string; mode: "FILL" | "FIT" | "CROP" | "TILE"; w: number; h: number; matrix: Mat;
      crop?: Mat; // CROP: layer 0-1 space to image 0-1 space
      tileScale: number; rotation: number;
    };

export interface StrokeModel {
  color: RGB01; // the first stop's colour when there is a gradient
  gradient?: Extract<ShapeFill, { type: "linear" }>;
  opacity: number;
  width: number;
  align: "INSIDE" | "CENTER" | "OUTSIDE";
  cap: "NONE" | "ROUND" | "SQUARE";
  join: "MITER" | "BEVEL" | "ROUND";
  miterLimit: number;
  dashes: number[];
}

export interface EffectModel {
  kind: "drop" | "inner";
  color: RGB01;
  opacity: number;
  x: number;
  y: number;
  blur: number;
  spread: number;
  blend: string;
  behind: boolean; // visible through a translucent layer
}

interface LayerBase {
  name: string;
  visible: boolean;
  locked: boolean;
  opacity: number;
  blend: string; // Figma BlendMode
  effects: EffectModel[];
  fillOpacity?: number; // Photoshop's "Fill": fades the contents but not the layer styles
}

export interface GroupModel extends LayerBase {
  kind: "group";
  children: LayerModel[];
  clip?: Outline; // vector mask
  mask?: MaskModel; // pixel mask
}

/** `png` is Figma's own render; `layers` is the fallback, painted here if that render is empty. */
export interface MaskModel {
  luminance: boolean;
  png?: Placed;
  layers: LayerModel[];
}

/** A rectangle or ellipse whose size and corners stay editable in Photoshop, in document pixels. */
export interface LiveShape {
  type: "rect" | "ellipse";
  box: { x0: number; y0: number; x1: number; y1: number };
  radii: [number, number, number, number]; // top left, top right, bottom right, bottom left
}

export interface ShapeModel extends LayerBase {
  kind: "shape";
  outline: Outline;
  live?: LiveShape;
  fill?: ShapeFill;
  overlays?: OverlayModel[]; // bottom to top
  stroke?: StrokeModel;
  edge?: StrokeModel; // a Stroke layer style over the fill, instead of `stroke`
  feather?: number; // softens the whole shape, as the standard deviation of a blur in px
}

/** Painted pixels, cropped to `outline` (by a vector mask unless it is a plain upright rectangle). */
export interface PixelModel extends LayerBase {
  kind: "pixels";
  outline: Outline;
  fill: PixelFill;
}

export interface Placed {
  bytes: Uint8Array;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A PNG of the layer as Figma draws it. Opacity and effects are already in the pixels. */
export interface PngModel extends LayerBase {
  kind: "png";
  png: Placed;
}

export interface TextRun {
  text: string;
  fontKey: string;
  family: string;
  style: string;
  size: number;
  color: RGB01;
  tracking: number; // 1/1000 em
  lineHeight: number | null; // px, null = Auto
  underline: boolean;
  strike: boolean;
  caps: "normal" | "all" | "small";
}

export interface TextModel extends LayerBase {
  kind: "text";
  runs: TextRun[];
  box: boolean;
  align: "LEFT" | "CENTER" | "RIGHT" | "JUSTIFIED";
  verticalAlign: "TOP" | "CENTER" | "BOTTOM";
  paragraphSpacing: number;
  paragraphIndent: number;
  w: number; // text box, before the matrix but after the export scale
  h: number;
  matrix: Mat; // rotation, skew and position only: sizes above are already scaled
  svg?: string; // Figma's SVG with live text, for the real baselines
  svgMatrix?: Mat; // SVG space to text box space
  glyphs: Outline; // Figma's outlines, for the preview
  strokes: StrokeModel[];
}

export type LayerModel = GroupModel | ShapeModel | PixelModel | PngModel | TextModel;

export interface DocModel {
  name: string;
  width: number;
  height: number;
  layers: LayerModel[];
  composite?: Placed;
}

export interface Warning {
  layer: string;
  text: string;
}

export interface FontSample {
  key: string;
  family: string;
  style: string;
  italic: boolean;
  pdf: Uint8Array | null;
}

export interface SelectedNode {
  id: string;
  name: string;
  type: string;
  width: number;
  height: number;
  textCount: number;
}

export type ToMain =
  | { type: "ready" }
  | { type: "export"; ids: string[]; scale: number; includeHidden: boolean }
  | { type: "next" }
  | { type: "resize"; height: number };

export type ToUI =
  | { type: "selection"; nodes: SelectedNode[] }
  | { type: "progress"; message: string; percent?: number }
  | { type: "error"; message: string }
  // One exported layer. The UI answers `next` when its PSD is written.
  | { type: "document"; doc: DocModel; images: Record<string, Uint8Array>; fonts: FontSample[]; index?: number; total?: number }
  | { type: "exported"; warnings: Warning[] };

/** Figma blend modes and their Photoshop names (the reverse of PSD2Fig's map). */
export const BLEND = {
  PASS_THROUGH: "pass through",
  NORMAL: "normal",
  DARKEN: "darken",
  MULTIPLY: "multiply",
  COLOR_BURN: "color burn",
  LINEAR_BURN: "linear burn",
  LIGHTEN: "lighten",
  SCREEN: "screen",
  COLOR_DODGE: "color dodge",
  LINEAR_DODGE: "linear dodge",
  OVERLAY: "overlay",
  SOFT_LIGHT: "soft light",
  HARD_LIGHT: "hard light",
  DIFFERENCE: "difference",
  EXCLUSION: "exclusion",
  HUE: "hue",
  SATURATION: "saturation",
  COLOR: "color",
  LUMINOSITY: "luminosity",
} as const;
