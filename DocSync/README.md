# DocSync

Export selected Figma frames to **one editable Word document** (`.docx`) that also opens in **Google Docs**.

Text arrives as normal paragraphs you can type in, not as a picture or floating text boxes.

## How it works

1. Select one or more frames and open the plugin.
2. Untick, drag or use ↑ / ↓ to choose and order the frames.
3. Type the **file name**, pick a **page size** and click **Export to Word**.
4. Open the file in Word, or upload it to Google Drive and choose **Open with → Google Docs**.

## What becomes what

| Figma | Document |
|-------|----------|
| Text | Paragraphs with font, size, weight, colour, links, line height and alignment |
| Large text | Heading 1–4 |
| Bulleted / numbered lists, typed `•` | Real lists |
| Rows and columns | Tables (borderless unless the design has borders) |
| Cards, buttons, coloured panels | Shaded table cells |
| Grids of cells | One real table |
| Lines | Rules and cell borders |
| Photos, icons, vectors | Inline pictures |
| Frame background | Page colour |

## Options

- **Page size**: A4, US Letter (wide frames turn landscape) or the frame's own size.
- **Enlarge text that would be too small to read**: a 1440px frame on A4 would give 6pt body text; this raises it to 10pt.
- **Turn large text into headings**: gives you an outline in Word and Google Docs.
- **Start each frame on a new page**.

## Limits

A document flows from top to bottom, so it is a close match to the design, not a pixel copy:

- Text on top of a photo is placed below the photo.
- Gradients become their average colour; rounded corners, shadows and blurs on boxes are dropped.
- Rotated text and masked groups become pictures.
- Decorative shapes partly behind text are left out (the plugin tells you).
- Fonts must be installed (Word) or available in Google Docs, otherwise they are substituted.

Auto Layout and tidy grouping give the best results. Everything runs locally; the plugin makes no network requests and never edits your file.

## Build

```
npm install
npm run build
npm test
```

Then in Figma: **Plugins → Development → Import plugin from manifest** and pick `manifest.json`.
