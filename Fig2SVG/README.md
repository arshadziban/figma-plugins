# LiveSVG

LiveSVG is a Figma plugin that exports selected layers as SVG with **editable text** for Adobe Illustrator. Figma's normal SVG export often outlines text, so it becomes paths you can't edit. LiveSVG keeps text as real `<text>` and cleans up the SVG so Illustrator opens it as live, editable type.

## Features

- Exports text as live `<text>` elements instead of outlines.
- Uses the same fonts as Figma. LiveSVG exports a small PDF of one text layer per font to read the exact PostScript name Figma embedded. Illustrator's SVG import only reads the **first** `font-family` entry and needs an exact match, so LiveSVG writes the name Illustrator matches reliably first: the full name (`'Urbanist Regular'`) for fonts with standard `Family-Style` PostScript names, or the PostScript name itself for fonts like `ArialMT` or `TimesNewRomanPSMT`. This was tested in Illustrator 2027, and it still works when a static and a variable copy of the same family are installed (that case used to turn Regular into Italic). The panel marks each font as **exact** or **guessed**.
- Matches Figma's layer structure. Figma exports frames, components and instances as groups too. LiveSVG removes those, so only real Figma groups become groups in Illustrator. A frame stays a group only if removing it would change the artwork: clipping that actually hides something, or frame opacity, blend mode or effects.
- Keeps each Figma text layer as one text object. Figma splits text with mixed styles (color, size, weight) into several `<text>` elements inside an extra group. LiveSVG merges them back, so Illustrator shows a group only where Figma has one.
- Converts `em` letter-spacing to absolute units, because Illustrator ignores `em`.
- Optionally keeps Figma layer names as object names in Illustrator.
- Exports one `.svg`, or a ZIP when several layers are selected.
- Reproduces layer blur and shadows exactly. Figma writes these as SVG filters, which Illustrator doesn't render the way Figma does. LiveSVG replaces each such layer with an embedded 2× PNG of exactly what Figma draws, in the same place. Layers that contain text keep their filter, so the text stays editable.
- Sets the artboard to the Figma frame. If a frame doesn't clip its content (for example a full-bleed background), Figma's SVG grows to fit the overflow. LiveSVG makes the artboard the frame's own size and leaves the overflow outside it as bleed.
- Fixes layer names with non-ASCII characters (Figma writes `Left · Client Projects` as `Left Â· Client Projects`) and removes the empty fill paths Figma adds to line-only vectors such as flag crosses.
- Keeps images embedded in the SVG. Figma exports an image fill as an empty shape filled with a pattern, and Illustrator shows that as an empty path. LiveSVG replaces each one with a real embedded image in the same place, cropped to the shape only when Figma crops it.
- Lists the fonts you need installed for Illustrator.
- Runs offline. The manifest blocks all network access.

## Installation

1. Open the Figma desktop app.
2. Go to **Plugins > Development > Import plugin from manifest**.
3. Select `LiveSVG/manifest.json`.

There is no build step.

## Usage

1. Select one or more frames or layers. The panel shows how many text layers each one contains.
2. Click **Export SVG**.
3. In Illustrator, use **File > Open** on the `.svg` (not Place or Import), then **File > Save As** and choose Adobe Illustrator (`.ai`).

## Notes

- The same fonts must be installed on the machine running Illustrator. If a font is missing, Illustrator highlights the text in pink. The text is still editable and fixes itself once you install the font.
- Every line of text lands exactly where it is in Figma. Illustrator can't read alignment or line height from SVG; it lays out joined lines left-aligned with Auto leading (120%). So LiveSVG joins a multi-line, single-style text layer into one point text with real line breaks only when that gives the same result: left-aligned lines whose line height is 120% of the font size. Centered or right-aligned text, other line heights, and mixed-style text keep one positioned line each. Illustrator opens these as separate text objects, at Figma's exact positions. Illustrator does not recreate Figma's fixed-width area text.
- Background blur needs what sits behind the layer, so Illustrator can't reproduce it from SVG.
- Avoid having two copies of a family installed at once (for example Google's static and variable files). If you add or remove fonts while Illustrator is open, restart Illustrator.
- Fonts that Figma loads from the web (Google Fonts in the browser or desktop app) are often not installed on your computer, so Illustrator replaces them. Install them, or activate them in Adobe Fonts, before opening the SVG.
- If a font is marked **guessed** and Illustrator shows the wrong one, turn off **Match Figma fonts exactly**, or pick the font again in Illustrator.
