# Figma Plugins

A collection of Figma plugins built for design workflow.

## Plugins

| Plugin | Description |
|--------|-------------|
| **DocSync** | Exports selected frames to one editable Word document (`.docx`) that also opens in Google Docs, with real paragraphs, headings, lists and tables (TypeScript + docx) |
| **Fig2PSD** | Exports selected layers as an editable Photoshop `.psd` with live text, shapes, groups and layer styles (TypeScript + ag-psd) |
| **Fig2SVG** | Exports selected layers as SVG with live, editable text (not outlines) that Illustrator opens with the right fonts, so you can save as `.ai` |
| **PDFMerge** | Merges selected frames into one multi-page PDF, with reorderable pages and a custom file name (TypeScript + pdf-lib) |
| **PSD2Fig** | Imports a `.psd` as editable Figma layers: live text, vector shapes, groups, effects and masks, with smart objects converted to native shapes (TypeScript + ag-psd) |
| **ShadesMaker** | Generates a full color scale (5% steps) as an Auto Layout frame from a selected rectangle's fill color |
| **SlideSync** | Exports selected frames to one editable `.pptx` (one slide per frame), keeping text editable and layer names intact |
| **Slugify** | Converts selected text or input into a URL-friendly slug and applies it to a layer |
| **Squeezr** | Exports and compresses selected frames, groups, or shapes with thumbnail previews |
| **TypeMacker** | Creates typography scales and text styles from presets, custom values, or existing selected layers |
| **TypeShift** | Updates the font family, weight, line height and letter spacing of multiple local text styles at once |

## Previews

| ShadesMaker | SlideSync | Slugify |
|:-:|:-:|:-:|
| <img src="ShadesMaker/shadesMacker.png" width="260" alt="ShadesMaker"> | <img src="SlideSync/image.png" width="260" alt="SlideSync"> | <img src="Slugify/slugify.png" width="260" alt="Slugify"> |

| Squeezr | TypeMacker | TypeShift |
|:-:|:-:|:-:|
| <img src="Squeezr/image.png" width="260" alt="Squeezr"> | <img src="TypeMacker/image.png" width="260" alt="TypeMacker"> | <img src="TypeShift/image.png" width="260" alt="TypeShift"> |

| PSD2Fig | PDFMerge |  |
|:-:|:-:|:-:|
| <img src="PSD2Fig/image.png" width="260" alt="PSD2Fig"> | <img src="PDFMerge/image.png" width="260" alt="PDFMerge"> |  |

## Usage

1. Open Figma and go to **Plugins -> Development -> Import plugin from manifest**
2. Select the `manifest.json` inside any plugin folder
3. Run the plugin from the Plugins menu

DocSync, Fig2PSD, PDFMerge and SlideSync must be built first (`npm install && npm run build` inside the plugin folder); see [DocSync/README.md](DocSync/README.md) and [SlideSync/README.md](SlideSync/README.md).
