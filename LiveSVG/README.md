# LiveSVG

LiveSVG is a Figma plugin that exports selected layers as SVG with **editable text** for Adobe Illustrator. Figma's normal SVG export often outlines text, so it becomes paths you can't edit. LiveSVG keeps text as real `<text>` and cleans up the SVG so Illustrator opens it as live, editable type.

## Features

- Exports text as live `<text>` elements instead of outlines.
- Uses the same fonts as Figma. Illustrator finds fonts by their PostScript name (for example `Arial-BoldMT`), so LiveSVG exports a small PDF of one text layer per font, reads the exact PostScript name Figma embedded, and writes it into the SVG. The panel marks each font as **exact** (read from Figma) or **guessed** (built as `Family-Style` when the name could not be read).
- Converts `em` letter-spacing to absolute units, because Illustrator ignores `em`.
- Optionally keeps Figma layer names as object names in Illustrator.
- Exports one `.svg`, or a ZIP when several layers are selected.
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
- Fonts that Figma loads from the web (Google Fonts in the browser or desktop app) are often not installed on your computer, so Illustrator replaces them. Install them, or activate them in Adobe Fonts, before opening the SVG.
- If a font is marked **guessed** and Illustrator shows the wrong one, turn off **Match Figma fonts exactly**, or pick the font again in Illustrator.
