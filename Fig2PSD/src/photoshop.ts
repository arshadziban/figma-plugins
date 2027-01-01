// Every adjustable assumption about how Photoshop displays what Fig2PSD writes.
//
// Each one says whether it was checked in Photoshop (2020, 21.2). The others come from reading the file format
// and ag-psd. The README's Photoshop checklist covers them; adjust the values here (and only here) if Photoshop disagrees.

import type { KeyDescriptorItem, UnitsValue } from "ag-psd";
import type { LiveShape, StrokeModel } from "./model";

/**
 * Where Photoshop puts the first baseline of box text: the distance from the box top to the first
 * baseline, as a fraction of the largest font size on the first line.
 * Adjust: if box text sits too LOW in Photoshop, raise it; if it sits too HIGH, lower it.
 * Not checked in Photoshop. One ratio can't suit every font.
 */
export const BOX_FIRST_BASELINE = 0.75;

/**
 * Extra width on the left and on the right of a text box, in px at 1x (multiplied by the export
 * scale). Stops rounding differences from wrapping a word early.
 * Adjust: raise it if lines wrap earlier than in Figma.
 * Not checked in Photoshop.
 */
export const BOX_WIDTH_PAD = 1;

/**
 * Extra height at the bottom of a text box, in line heights. Photoshop hides a line that does not
 * fit completely inside its box.
 * Adjust: raise it if the last line disappears; lower it if boxes are too tall.
 * Not checked in Photoshop.
 */
export const BOX_HEIGHT_PAD = 1;

/**
 * Deepest group nesting written. Deeper groups are dissolved into their parent, or become an image.
 * Adjust: lower it if `08-nested-groups` loses levels; raise it if Photoshop accepts more.
 * Not checked in Photoshop.
 */
export const MAX_GROUP_DEPTH = 10;

/** The largest Feather Photoshop accepts, in px. */
export const MAX_FEATHER = 1000;

/**
 * Largest document side in px. Bigger exports are refused, because every layer needs its own pixels
 * in memory. PSD itself allows 30000.
 * Adjust: lower it if large exports crash Figma.
 * Not checked in Photoshop or Figma.
 */
export const MAX_SIDE = 16384;

/**
 * Largest document area in px (100 megapixels), for the same reason as MAX_SIDE.
 * Adjust: lower it if large exports crash Figma.
 * Not checked in Photoshop or Figma.
 */
export const MAX_PIXELS = 100_000_000;

/**
 * Turns a Figma shadow (offset, blur, spread) into Photoshop's Drop/Inner Shadow settings.
 * `angle` is where the light comes FROM, counter-clockwise in degrees, so 120 falls down and right.
 * `size` covers blur and spread together; `choke` is the percentage of it that is solid.
 * Adjust: flip a sign in `angle` if shadows fall the wrong way; scale `size` if they look too soft
 * or too hard. `choke` is a percentage even though the file labels it pixels.
 * A negative spread has no Photoshop equivalent and is treated as 0 (the exporter warns about it).
 * Not checked in Photoshop.
 */
export function shadowToPhotoshop({ x, y, blur, spread }: { x: number; y: number; blur: number; spread: number }) {
  const grow = Math.max(spread, 0);
  const size = blur + grow;
  return {
    angle: (Math.atan2(y, -x || 0) * 180) / Math.PI,
    distance: Math.hypot(x, y),
    size,
    choke: size > 0 ? (100 * grow) / size : 0,
    useGlobalLight: false,
  };
}

/**
 * Photoshop's gradient angle for a gradient running along (dx, dy). Figma's y axis points down and
 * Photoshop's angle is counter-clockwise, so 0 runs left to right and 90 runs bottom to top.
 * Checked in Photoshop 2020.
 */
export function gradientAngle(dx: number, dy: number): number {
  return (Math.atan2(-dy || 0, dx) * 180) / Math.PI;
}

/**
 * Length of the line Photoshop spreads a linear gradient over: through the centre of a w x h box, in
 * direction (dx, dy), cut where it meets the box edges. Figma's stops are remapped onto this line.
 * Checked in Photoshop 2020, diagonals included.
 */
export function gradientSpan(w: number, h: number, dx: number, dy: number): number {
  const length = Math.hypot(dx, dy);
  if (!length) return 0;
  const cos = Math.abs(dx) / length, sin = Math.abs(dy) / length;
  return Math.min(cos > 1e-9 ? w / cos : Infinity, sin > 1e-9 ? h / sin : Infinity);
}

/**
 * Gradient options that `gradientSpan` relies on: aligned with the layer, at 100% scale unless a gradient says otherwise.
 * Checked in Photoshop 2020.
 */
export const GRADIENT_PLACEMENT = { align: true, scale: 1 };

/**
 * How Photoshop lays a round gradient over a w x h box. Checked in Photoshop 2020: at 100% scale its radius
 * is half the line of a linear gradient at the same angle, and its offset counts in box widths and heights.
 * The Scale slider stops at 150%, so a large one is turned to the diagonal, which is the longest line.
 */
export function radialPlacement(w: number, h: number, radius: number): { angle: number; scale: number } {
  const across = (2 * radius) / w;
  if (across <= 1.5) return { angle: 0, scale: across };
  return { angle: (Math.atan2(h, w) * 180) / Math.PI, scale: (2 * radius) / Math.hypot(w, h) };
}

/**
 * Photoshop's gradient Smoothness, and what to multiply stop locations by. Checked in Photoshop 2020: 100%
 * bends the colours by up to 13 of 255 steps, while 0% mixes them evenly like Figma. ag-psd multiplies every
 * location by the smoothness, which loses them at 0; the lowest step above it, undone in the locations, doesn't.
 */
export const EVEN_GRADIENT = { smoothness: 1 / 4096, locations: 4096 };

/**
 * How a see-through stroke is stored. Photoshop has no opacity slider for a shape's stroke, so
 * "gradient" writes a same-colour gradient with opacity stops, which can be seen and edited there.
 * "opacity" writes the stroke's stored opacity value instead. Only one of them is ever used.
 * Adjust: switch to "opacity" if see-through strokes look wrong over their fill.
 * Not checked in Photoshop.
 */
export const TRANSLUCENT_STROKE: "gradient" | "opacity" = "gradient";

/**
 * What makes a path a live shape, with editable W, H and corner radii. Types: 1 rectangle, 2 rounded
 * rectangle, 5 ellipse. The box and radii are document pixels, which a resolution of 72 keeps 1:1.
 * Adjust: if a shape draws but shows no radius fields, add `keyOriginBoxCorners` (the four corners,
 * clockwise from the top left) and an identity `transform` of [1, 0, 0, 1, 0, 0].
 * Not checked in Photoshop.
 */
export function liveOrigin({ type, box, radii }: LiveShape): KeyDescriptorItem {
  const px = (value: number): UnitsValue => ({ units: "Pixels", value });
  const rounded = type === "rect" && radii.some((r) => r > 0);
  return {
    keyOriginType: type === "ellipse" ? 5 : rounded ? 2 : 1,
    keyOriginResolution: 72,
    keyOriginShapeBoundingBox: { top: px(box.y0), left: px(box.x0), bottom: px(box.y1), right: px(box.x1) },
    ...(rounded ? { keyOriginRRectRadii: { topLeft: px(radii[0]), topRight: px(radii[1]), bottomRight: px(radii[2]), bottomLeft: px(radii[3]) } } : {}),
  };
}

/**
 * The box Photoshop lays a stroke's gradient over: the path's box, grown by how far the stroke
 * reaches outside it.
 * Adjust: return `box` unchanged if gradient strokes come out stretched or shifted.
 * Not checked in Photoshop.
 */
export function gradientStrokeBox(box: LiveShape["box"], stroke: Pick<StrokeModel, "align" | "width">): LiveShape["box"] {
  const r = stroke.align === "INSIDE" ? 0 : stroke.align === "CENTER" ? stroke.width / 2 : stroke.width;
  return { x0: box.x0 - r, y0: box.y0 - r, x1: box.x1 + r, y1: box.y1 + r };
}
