// Every adjustable assumption about how Photoshop displays what Fig2PSD writes.
//
// NONE OF THESE HAVE BEEN CHECKED IN PHOTOSHOP. They come from reading the file format and ag-psd,
// not from looking at a result. `npm run samples` writes PSDs that show each one against a guide;
// adjust the values here (and only here) if Photoshop disagrees.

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
 * Adjust: flip the sign of `dy` if vertical gradients come out upside down.
 * Not checked in Photoshop.
 */
export function gradientAngle(dx: number, dy: number): number {
  return (Math.atan2(-dy || 0, dx) * 180) / Math.PI;
}

/**
 * Length of the line Photoshop spreads a linear gradient over: through the centre of a w x h box, in
 * direction (dx, dy), cut where it meets the box edges. Figma's stops are remapped onto this line.
 * Adjust: if the colours of a DIAGONAL gradient sit too close together or too far apart, this is the
 * formula to change. Horizontal and vertical gradients don't depend on it.
 * Not checked in Photoshop; diagonals are an assumption.
 */
export function gradientSpan(w: number, h: number, dx: number, dy: number): number {
  const length = Math.hypot(dx, dy);
  if (!length) return 0;
  const cos = Math.abs(dx) / length, sin = Math.abs(dy) / length;
  return Math.min(cos > 1e-9 ? w / cos : Infinity, sin > 1e-9 ? h / sin : Infinity);
}

/**
 * Gradient options that `gradientSpan` relies on: aligned with the layer, at 100% scale.
 * Adjust: only together with `gradientSpan`.
 * Not checked in Photoshop.
 */
export const GRADIENT_PLACEMENT = { align: true, scale: 1 };
