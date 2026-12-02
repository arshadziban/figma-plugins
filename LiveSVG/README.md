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
- Each line of a multi-line text box comes in as a separate line of point text. Illustrator does not recreate Figma's fixed-width area text.
- Avoid having two copies of a family installed at once (for example Google's static and variable files). If you add or remove fonts while Illustrator is open, restart Illustrator.
- Fonts that Figma loads from the web (Google Fonts in the browser or desktop app) are often not installed on your computer, so Illustrator replaces them. Install them, or activate them in Adobe Fonts, before opening the SVG.
- If a font is marked **guessed** and Illustrator shows the wrong one, turn off **Match Figma fonts exactly**, or pick the font again in Illustrator.
